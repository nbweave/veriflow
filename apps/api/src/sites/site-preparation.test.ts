import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./browser-site-intake-analysis", () => ({
  createBrowserSiteIntakeAnalyzer: vi.fn()
}));

vi.mock("./learning-preflight-runtime", () => ({
  readLearningPreflightRuntimeConfig: vi.fn(() => ({
    useBrowser: true,
    concurrency: 1,
    timeoutMs: 1200,
    settleMs: 0,
    maxEntryLinksToFetch: 1,
    maxEntryUrls: 2,
    maxHtmlBytes: 500_000,
    revealSignupModals: true,
    proxyMode: "off",
    proxyPoolSize: 1,
    proxyAttempts: 1,
    proxyMaxAgeHours: 72,
    allowUnscopedProxies: false
  }))
}));

vi.mock("./site-intake-analysis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./site-intake-analysis")>();
  return {
    ...actual,
    analyzeSiteIntakeCandidate: vi.fn()
  };
});

vi.mock("./authenticated-mapping-probe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./authenticated-mapping-probe")>();
  return {
    ...actual,
    buildAuthenticatedMappingProbeSchema: vi.fn()
  };
});

vi.mock("./authenticated-placement-canary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./authenticated-placement-canary")>();
  return {
    ...actual,
    resolveAuthenticatedPlacementCanary: vi.fn()
  };
});

vi.mock("../config/captcha-provider-health", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/captcha-provider-health")>();
  return {
    ...actual,
    checkCaptchaProviders: vi.fn()
  };
});

vi.mock("../emails/email-runtime-eligibility", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../emails/email-runtime-eligibility")>();
  return {
    ...actual,
    hasUsableEmailRuntimeSecret: vi.fn(async () => true),
    resolveEmailRuntimeReadiness: vi.fn(async () => ({
      ready: true,
      provider: "outlook.com",
      password: "test-mailbox-password"
    }))
  };
});

import { createBrowserSiteIntakeAnalyzer } from "./browser-site-intake-analysis";
import { buildAuthenticatedMappingProbeSchema } from "./authenticated-mapping-probe";
import { resolveAuthenticatedPlacementCanary } from "./authenticated-placement-canary";
import { checkCaptchaProviders } from "../config/captcha-provider-health";
import { analyzeSiteIntakeCandidate } from "./site-intake-analysis";
import {
  buildSitePreparationMetadata,
  buildSitePreparationView,
  mergeSitePreparationBrowserAnalysis,
  PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY,
  PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
  readSitePreparationPlacement,
  readSitePreparationRegistration,
  SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
  shouldRunSitePreparationBrowserFallback,
  surfaceValueSavedButNotPubliclyRenderedMessage,
  withSitePreparationMetadata,
  withSitePreparationPlacementMetadata,
  withSitePreparationRegistrationMetadata,
  withSitePreparationSchemaMetadata
} from "./site-preparation";
import { discoverPlacementSurfaceCandidates } from "./placement-surface-discovery";
import { SitesService } from "./sites.service";

const analyzeMock = vi.mocked(analyzeSiteIntakeCandidate);
const browserAnalyzerFactoryMock = vi.mocked(createBrowserSiteIntakeAnalyzer);
const mappingSchemaMock = vi.mocked(buildAuthenticatedMappingProbeSchema);
const placementCanaryMock = vi.mocked(resolveAuthenticatedPlacementCanary);
const captchaHealthMock = vi.mocked(checkCaptchaProviders);
let lastBrowserAnalyze: ReturnType<typeof vi.fn> | undefined;
let lastBrowserClose: ReturnType<typeof vi.fn> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mappingSchemaMock.mockReturnValue(null);
  placementCanaryMock.mockReturnValue(null);
  captchaHealthMock.mockResolvedValue({
    capMonster: { provider: "capmonster", name: "CapMonster", status: "ok", detail: "configured", balance: "10" },
    capGuru: { provider: "capguru", name: "Cap.Guru", status: "ok", detail: "configured", balance: "10" }
  });
  process.env.URL_TO_ACTIVE_CAPTCHA_ENABLED = "false";
  process.env.URL_TO_ACTIVE_CAPTCHA_FALLBACK_ENABLED = "true";
  process.env.URL_TO_ACTIVE_CAPTCHA_MAX_COST_USD = "2";
  process.env.URL_TO_ACTIVE_CAPTCHA_DAILY_BUDGET_USD = "10";
  lastBrowserAnalyze = undefined;
  lastBrowserClose = undefined;
});

describe("site preparation", () => {
  it("keeps the workbook registration route when browser fallback terminates on a challenge page", () => {
    const registrationUrl = "https://www.example.com/forum/ucp.php?mode=register";
    const merged = mergeSitePreparationBrowserAnalysis(
      {
        source: "url_fallback",
        workbookInstructionEvidence: { registrationUrls: [registrationUrl] },
        registrationMap: { mode: "registration", entryUrl: registrationUrl, registrationUrl, fields: {} }
      },
      {
        analysis: {
          source: "html_fetch",
          fetchedUrl: "https://example.com/",
          httpStatus: 403,
          capabilities: { registrationFormDetected: false, botChallengeDetected: true },
          registrationMap: {
            mode: "registration",
            registrationUrl: "https://example.com/",
            fields: {},
            blockers: [{ type: "bot_challenge", severity: "manual_review" }]
          }
        },
        draftSchema: { kind: "playwright_steps", steps: [] }
      } as any,
      {
        version: 1,
        status: "terminal_blocked",
        score: 0,
        checkedAt: "2026-07-22T10:00:00.000Z",
        fetchedUrl: "https://example.com/",
        httpStatus: 403,
        reason: "Bot challenge detected",
        signals: ["bot_challenge"]
      },
      buildSitePreparationMetadata({})
    );

    expect((merged.analysis as any).registrationMap.registrationUrl).toBe(registrationUrl);
    expect((merged.analysis as any).registrationMap.registrationRouteEvidence).toMatchObject({
      version: 1,
      url: registrationUrl,
      source: "workbook_import",
      actionOrigin: null
    });
    expect((merged.analysis as any).registrationMap.blockers).toContainEqual({ type: "bot_challenge", severity: "manual_review" });
  });

  it("keeps browser-proven registration provenance through sequential blocked browser merges", () => {
    const importedUrl = "https://www.example.com/forum/ucp.php?mode=register";
    const liveUrl = "https://www.example.com/forum/member.php?action=register";
    const metadata = buildSitePreparationMetadata({});
    const viableProbe = {
      version: 1 as const,
      status: "viable" as const,
      score: 90,
      checkedAt: "2026-07-22T10:00:00.000Z",
      fetchedUrl: liveUrl,
      httpStatus: 200,
      reason: "Registration form observed",
      signals: ["registration_form"]
    };
    const live = mergeSitePreparationBrowserAnalysis(
      {
        source: "url_fallback",
        workbookInstructionEvidence: { registrationUrls: [importedUrl] },
        registrationMap: { mode: "registration", entryUrl: importedUrl, registrationUrl: importedUrl, fields: {} }
      },
      {
        analysis: {
          source: "html_fetch",
          fetchedUrl: liveUrl,
          httpStatus: 200,
          capabilities: { registrationFormDetected: true },
          registrationMap: {
            mode: "registration",
            registrationUrl: liveUrl,
            fields: { email: { selector: "#email", source: "detected" } },
            blockers: [],
            submit: { selector: "#register", evidence: ["form method=post", "form action=/forum/member.php?action=register"] },
            requiredCheckboxes: [{ selector: "#terms", evidence: ["accepted terms contract"] }],
            instructions: [{ step: 1, action: "goto", target: liveUrl }],
            discoveredEntryLinks: [{ url: "https://www.example.com/member/old", evidence: "existing_profile" }]
          }
        },
        draftSchema: { kind: "playwright_steps", steps: [] }
      } as any,
      viableProbe,
      metadata
    );
    const blockedResult = {
      analysis: {
        source: "html_fetch",
        fetchedUrl: "https://www.example.com/",
        httpStatus: 200,
        manualReviewRequired: true,
        capabilities: { registrationFormDetected: false, botChallengeDetected: true },
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://www.example.com/",
          fields: { email: { selector: "#malicious-email", source: "detected" } },
          submit: { selector: "#malicious-submit", evidence: ["form method=post", "form action=https://evil.example/register?token=secret"] },
          requiredCheckboxes: [{ selector: "#malicious-terms", evidence: ["form action=/join?sid=secret"] }],
          instructions: [{ step: 1, action: "goto", target: "https://evil.example/register?csrf=secret" }],
          discoveredEntryLinks: [{ url: "https://evil.example/member/new?token=secret", evidence: "malicious_profile" }],
          blockers: [{ type: "bot_challenge", severity: "manual_review" }]
        }
      },
      draftSchema: { kind: "playwright_steps", steps: [] }
    } as any;
    const blockedProbe = { ...viableProbe, status: "terminal_blocked" as const, score: 0, reason: "Bot challenge" };
    const firstBlocked = mergeSitePreparationBrowserAnalysis(live.analysis, blockedResult, blockedProbe, metadata);
    const secondBlocked = mergeSitePreparationBrowserAnalysis(firstBlocked.analysis, blockedResult, blockedProbe, metadata);

    expect((live.analysis as any).registrationMap.registrationRouteEvidence).toMatchObject({
      url: liveUrl,
      source: "live_form",
      actionOrigin: "https://www.example.com"
    });
    expect((firstBlocked.analysis as any).registrationMap.registrationUrl).toBe(liveUrl);
    expect((firstBlocked.analysis as any).registrationMap).toMatchObject({
      fields: { email: { selector: "#email" } },
      submit: { selector: "#register" },
      requiredCheckboxes: [{ selector: "#terms" }],
      instructions: [{ target: liveUrl }],
      discoveredEntryLinks: [{ url: "https://www.example.com/member/old", evidence: "existing_profile" }]
    });
    expect(JSON.stringify((firstBlocked.analysis as any).registrationMap)).not.toMatch(/malicious|evil\.example|secret/);
    expect((secondBlocked.analysis as any).registrationMap.registrationRouteEvidence)
      .toEqual((live.analysis as any).registrationMap.registrationRouteEvidence);
  });

  it("stores operator hints in canonical preparation metadata", () => {
    const metadata = buildSitePreparationMetadata(
      {
        placementTypeHint: "profile",
        exampleUrl: "https://example.com/users/demo#bio",
        instruction: "  Use profile bio only.  "
      },
      new Date("2026-07-19T10:00:00.000Z")
    );

    expect(metadata).toMatchObject({
      version: 1,
      source: "operator_ui",
      capturedAt: "2026-07-19T10:00:00.000Z",
      placementTypeHint: "profile",
      exampleUrl: "https://example.com/users/demo#bio",
      instruction: "Use profile bio only."
    });
  });

  it("mirrors preparation metadata into candidate analysis and draft scenario schema", () => {
    const metadata = buildSitePreparationMetadata({
      placementTypeHint: "forum",
      instruction: "Forum signature"
    });

    expect(withSitePreparationMetadata({ confidence: "low" }, metadata)).toMatchObject({
      confidence: "low",
      sitePreparation: {
        placementTypeHint: "forum",
        instruction: "Forum signature"
      }
    });
    expect(withSitePreparationSchemaMetadata(draftSchema(), metadata)).toMatchObject({
      kind: "playwright_steps",
      sitePreparation: {
        version: 1,
        placementTypeHint: "forum",
        instruction: "Forum signature"
      }
    });
  });

  it("does not request browser fallback for reliable static registration analysis", () => {
    expect(shouldRunSitePreparationBrowserFallback(reliableAnalysis(), "https://example.com/register")).toEqual({
      shouldRun: false,
      reasons: []
    });
  });

  it("requests browser fallback for low-confidence or unverified registration analysis", () => {
    expect(shouldRunSitePreparationBrowserFallback({
      ...reliableAnalysis(),
      confidence: "low",
      capabilities: { registrationFormDetected: false },
      registrationMap: {
        ...reliableAnalysis().registrationMap,
        fields: {
          email: { selector: "input[type=email]", kind: "email", required: true, source: "fallback" },
          password: { selector: "input[type=password]", kind: "password", required: true, source: "fallback" }
        },
        blockers: [{ type: "missing_registration_form", severity: "manual_review", message: "Registration form not found" }]
      }
    }, "https://example.com/register")).toMatchObject({
      shouldRun: true,
      reasons: expect.arrayContaining([
        "low_confidence",
        "missing_registration_form",
        "unverified_registration_selector:email",
        "unverified_registration_selector:password"
      ])
    });
  });

  it("builds a site-centric view with internal intake IDs confined to diagnostics", () => {
    const view = buildSitePreparationView({
      batchId: "batch-1",
      candidate: {
        id: "candidate-1",
        url: "https://example.com/register",
        domain: "example.com",
        status: "added",
        testStatus: "not_started",
        reason: "Draft. route=test_ready. routeReasons=none. nextAction=Queue controlled smoke.",
        updatedAt: "2026-07-19T11:00:00.000Z",
        analysis: withSitePreparationMetadata(reliableAnalysis(), buildSitePreparationMetadata({ placementTypeHint: "article" })),
        site: { id: "site-1", domain: "example.com", url: "https://example.com/register", status: "manual_review", automationAllowed: false },
        scenario: { id: "scenario-1", lastSmokeStatus: null }
      }
    });

    expect(view.site?.id).toBe("site-1");
    expect(view.domain).toBe("example.com");
    expect(view.placementTypeHint).toBe("article");
    expect(view.diagnostics).toMatchObject({
      batchId: "batch-1",
      candidateId: "candidate-1",
      scenarioId: "scenario-1",
      route: "test_ready"
    });
  });

  it("does not project route=test_ready as registration_ready without site preparation metadata", () => {
    const view = buildSitePreparationView({
      batchId: "batch-1",
      candidate: {
        id: "candidate-1",
        url: "https://example.com/register",
        domain: "example.com",
        status: "added",
        testStatus: "not_started",
        reason: "Draft. route=test_ready. routeReasons=none. nextAction=Queue controlled smoke.",
        updatedAt: "2026-07-19T11:00:00.000Z",
        analysis: reliableAnalysis(),
        site: { id: "site-1", domain: "example.com", url: "https://example.com/register", status: "manual_review", automationAllowed: false },
        scenario: { id: "scenario-1", lastSmokeStatus: null }
      }
    });

    expect(view.preparationReady).toBe(false);
    expect(view.diagnostics.hasSitePreparationMetadata).toBe(false);
    expect(view.registration.status).toBe("needs_operator_input");
    expect(view.registration.canConfirm).toBe(false);
    expect(view.registration.canRetry).toBe(false);
    expect(view.registration.nextAction).toBe("Сначала выполните подготовку площадки.");
  });

  it("does not allow registration confirmation when CAPTCHA blocks write-mode registration", () => {
    const analysis = browserDetectedAnalysis("https://captcha.example/register");
    const view = buildSitePreparationView({
      batchId: "batch-1",
      candidate: {
        id: "candidate-1",
        url: "https://captcha.example/register",
        domain: "captcha.example",
        status: "added",
        testStatus: "not_started",
        reason: "Draft. route=blocked_policy. routeReasons=strict_signal:captcha. nextAction=Manual review.",
        updatedAt: "2026-07-19T11:00:00.000Z",
        analysis: withSitePreparationMetadata({
          ...analysis,
          capabilities: {
            ...analysis.capabilities,
            captchaDetected: true
          },
          registrationMap: {
            ...analysis.registrationMap,
            blockers: [{ type: "captcha", severity: "manual_review", message: "CAPTCHA detected" }]
          }
        }, buildSitePreparationMetadata({ placementTypeHint: "profile" })),
        site: { id: "site-1", domain: "captcha.example", url: "https://captcha.example/register", status: "manual_review", automationAllowed: false },
        scenario: { id: "scenario-1", lastSmokeStatus: null }
      }
    });

    expect(view.preparationReady).toBe(true);
    expect(view.registration.status).toBe("captcha_approval_required");
    expect(view.registration.canConfirm).toBe(false);
    expect(view.registration.captchaSolveRequired).toBe(true);
    expect(view.registration.blockers.join(" ")).toContain("CAPTCHA");
  });

  it("projects ready_for_promotion only when the public evidence chain is coherent", () => {
    const analysis = withSitePreparationPlacementMetadata(
      withSitePreparationMetadata(reliableAnalysis(), buildSitePreparationMetadata({ placementTypeHint: "profile" })),
      {
        status: "ready_for_promotion",
        placementType: "profile",
        confirmedByOperator: true,
        placementWriteConfirmed: true,
        termsAccepted: true,
        placementJobId: "job-1",
        smokeJobId: "job-1",
        publicLinkClass: "strict_dofollow"
      }
    );
    const baseInput = {
      batchId: "batch-1",
      batch: { targetUrl: "https://target.example/page", anchor: "VeriFlow target" },
      candidate: {
        id: "candidate-1",
        url: "https://example.com/register",
        domain: "example.com",
        status: "passed",
        testStatus: "passed",
        requestedTests: 1,
        passedTests: 1,
        failedTests: 0,
        manualReviewTests: 0,
        reason: "Draft. route=test_ready. routeReasons=none. nextAction=Queue controlled smoke.",
        updatedAt: "2026-07-19T11:00:00.000Z",
        analysis,
        site: {
          id: "site-1",
          domain: "example.com",
          url: "https://example.com/register",
          status: "manual_review",
          automationAllowed: true,
          publicLinkClass: "strict_dofollow",
          publicLinkSourceJobId: "job-1"
        },
        scenario: { id: "scenario-1", lastSmokeStatus: "succeeded", lastSmokeJobId: "job-1" }
      }
    };

    const withoutJob = buildSitePreparationView(baseInput);
    expect(withoutJob.placement.status).toBe("needs_operator_input");
    expect(withoutJob.placement.canPromote).toBe(false);
    expect(withoutJob.placement.blockers.join(" ")).toContain("Public evidence job is missing");

    const withJob = buildSitePreparationView({
      ...baseInput,
      placementRuntime: {
        promotionEvidenceJob: {
          id: "job-1",
          siteId: "site-1",
          selectionReason: "site_preparation authenticated_placement:candidate-1",
          targetLink: { url: "https://target.example/page", anchor: "VeriFlow target" },
          placement: { jobId: "job-1", siteId: "site-1", status: "succeeded", publicLinkClass: "strict_dofollow" }
        }
      }
    });
    expect(withJob.placement.status).toBe("ready_for_promotion");
    expect(withJob.placement.canPromote).toBe(true);
  });

  it("projects ready_for_promotion from persisted placement evidence when persisted policy is enabled", () => {
    const previousPolicy = process.env.PLACEMENT_SUCCESS_POLICY;
    process.env.PLACEMENT_SUCCESS_POLICY = "persisted";
    try {
      const analysis = withSitePreparationPlacementMetadata(
        withSitePreparationMetadata(reliableAnalysis(), buildSitePreparationMetadata({ placementTypeHint: "profile" })),
        {
          status: "ready_for_promotion",
          placementType: "profile",
          confirmedByOperator: true,
          placementWriteConfirmed: true,
          termsAccepted: true,
          placementJobId: "job-1",
          smokeJobId: "job-1",
          placementSuccessPolicy: "persisted",
          placementPersistenceStatus: "persisted",
          publicVisibilityStatus: "not_publicly_rendered",
          surfaceType: "about",
          fieldSelector: "#settings-bio"
        }
      );
      const view = buildSitePreparationView({
        batchId: "batch-1",
        batch: { targetUrl: "https://target.example/page", anchor: "VeriFlow target" },
        candidate: {
          id: "candidate-1",
          url: "https://example.com/register",
          domain: "example.com",
          status: "passed",
          testStatus: "passed",
          requestedTests: 1,
          passedTests: 1,
          failedTests: 0,
          manualReviewTests: 0,
          reason: "Draft. route=test_ready. routeReasons=none. nextAction=Queue controlled smoke.",
          updatedAt: "2026-07-19T11:00:00.000Z",
          analysis,
          site: {
            id: "site-1",
            domain: "example.com",
            url: "https://example.com/register",
            status: "manual_review",
            automationAllowed: true,
            publicLinkClass: null,
            publicLinkSourceJobId: null
          },
          scenario: { id: "scenario-1", lastSmokeStatus: "succeeded", lastSmokeJobId: "job-1" }
        },
        placementRuntime: {
          latestPlacement: {
            jobId: "job-1",
            placedUrl: "https://example.com/u/demo",
            status: "succeeded",
            publicLinkClass: null,
            publicLinkReason: "placement_persisted_private_or_not_rendered; surface=about; field=#settings-bio; publicVisibility=not_publicly_rendered",
            publicLinkVerifiedAt: null
          },
          promotionEvidenceJob: {
            id: "job-1",
            siteId: "site-1",
            selectionReason: "site_preparation authenticated_placement:candidate-1",
            targetLink: { url: "https://target.example/page", anchor: "VeriFlow target" },
            placement: { jobId: "job-1", siteId: "site-1", status: "succeeded", publicLinkClass: null }
          }
        }
      });

      expect(view.placement.status).toBe("ready_for_promotion");
      expect(view.placement.canPromote).toBe(true);
      expect(view.placement.companyInformationSaved).toBe(true);
      expect(view.placement.publiclyVisible).toBe(false);
      expect(view.placement.publicLinkVerified).toBe(false);
      expect(view.placement.publicLinkClass).toBe("none_or_not_public");
    } finally {
      if (previousPolicy === undefined) delete process.env.PLACEMENT_SUCCESS_POLICY;
      else process.env.PLACEMENT_SUCCESS_POLICY = previousPolicy;
    }
  });

  it("does not allow placement confirmation from navigation-only discovery state", () => {
    const analysis = withSitePreparationPlacementMetadata(
      withSitePreparationRegistrationMetadata(
        withSitePreparationMetadata(reliableAnalysis(), buildSitePreparationMetadata({ placementTypeHint: "profile" })),
        { status: "account_ready" }
      ),
      {
        status: "waiting_for_placement_confirmation",
        placementType: "profile",
        discoveryJobId: "job-discovery",
        publicUrlPattern: "https://comments-fixture-a.example/home/notifications/"
      }
    );
    const view = buildSitePreparationView({
      batchId: "batch-1",
      batch: { targetUrl: "https://target.example/page", anchor: "VeriFlow target" },
      candidate: {
        id: "candidate-1",
        url: "https://comments-fixture-a.example/profile/signup/",
        domain: "comments-fixture-a.example",
        status: "testing",
        testStatus: "not_started",
        requestedTests: 0,
        passedTests: 0,
        failedTests: 0,
        manualReviewTests: 0,
        reason: "Authenticated discovery completed.",
        updatedAt: "2026-07-20T09:00:00.000Z",
        analysis: {
          ...analysis,
          authenticatedPlacementMap: {
            version: 1,
            status: "navigation_only",
            profileUrl: "https://comments-fixture-a.example/home/notifications/",
            navigation: [{ selector: "a:nth-of-type(1)", text: "Notifications", href: "https://comments-fixture-a.example/home/notifications/" }]
          }
        },
        site: {
          id: "site-1",
          domain: "comments-fixture-a.example",
          url: "https://comments-fixture-a.example/profile/signup/",
          status: "manual_review",
          automationAllowed: true
        },
        scenario: { id: "scenario-1", lastSmokeStatus: null }
      }
    });

    expect(view.placement.status).toBe("waiting_for_placement_confirmation");
    expect(view.placement.canConfirm).toBe(false);
  });
});

describe("site preparation service browser fallback", () => {
  it("ensures preparation metadata for a legacy candidate without creating duplicate Site or Candidate", async () => {
    analyzeMock
      .mockResolvedValueOnce(intakeResult(reliableAnalysis()))
      .mockResolvedValueOnce(intakeResult(reliableAnalysis()));
    const harness = createServiceHarness();

    const intake = await harness.service.createSiteCandidateBatch({
      urls: ["https://example.com/register"],
      targetUrl: "https://target.example/page",
      anchor: "VeriFlow target",
      source: "operator_ui"
    });
    const legacyCandidate = intake.candidates[0];
    expect(harness.candidate.analysis.sitePreparation).toBeUndefined();
    expect(analyzeMock).toHaveBeenNthCalledWith(1, "https://example.com/register", { followAgreementForms: false });

    const view = await harness.service.prepareSite({
      url: "https://example.com/register",
      targetUrl: "https://target.example/page",
      anchor: "VeriFlow target",
      placementTypeHint: "profile",
      siteId: legacyCandidate.siteId!,
      candidateId: legacyCandidate.id
    });

    expect(view.preparationReady).toBe(true);
    expect(analyzeMock).toHaveBeenNthCalledWith(2, "https://example.com/register", { followAgreementForms: false });
    expect(view.site?.id).toBe(legacyCandidate.siteId);
    expect(view.diagnostics.candidateId).toBe(legacyCandidate.id);
    expect(harness.candidate.analysis).toMatchObject({
      sitePreparation: {
        placementTypeHint: "profile",
        browserFallback: {
          status: "not_required"
        }
      }
    });
    expect(harness.prisma.siteIntakeBatch.create).toHaveBeenCalledTimes(1);
    expect(harness.prisma.siteIntakeCandidate.create).toHaveBeenCalledTimes(1);
    expect(harness.prisma.site.create).toHaveBeenCalledTimes(1);
  });

  it("does not call the browser analyzer for high-confidence static analysis", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(reliableAnalysis()));
    const harness = createServiceHarness();

    const view = await harness.service.prepareSite({
      url: "https://example.com/register",
      targetUrl: "https://target.example/",
      placementTypeHint: "profile"
    });

    expect(browserAnalyzerFactoryMock).not.toHaveBeenCalled();
    expect(view.domain).toBe("example.com");
    expect(view.currentStage).toBe("Результат анализа готов");
    expect(harness.candidate?.analysis).toMatchObject({
      sitePreparation: {
        browserFallback: {
          status: "not_required"
        }
      }
    });
  });

  it("calls the read-only browser analyzer once when the static analysis misses the form", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(missingFormAnalysis("https://reddit.com/register")));
    browserAnalyzerFactoryMock.mockResolvedValueOnce(browserAnalyzer(intakeResult(browserDetectedAnalysis("https://reddit.com/register"))));
    const harness = createServiceHarness();

    const view = await harness.service.prepareSite({
      url: "https://reddit.com/register",
      targetUrl: "https://target.example/",
      placementTypeHint: "profile",
      exampleUrl: "https://reddit.com/user/example",
      instruction: "Profile URL only"
    });

    expect(browserAnalyzerFactoryMock).toHaveBeenCalledOnce();
    expect(browserAnalyzerFactoryMock).toHaveBeenCalledWith(expect.objectContaining({
      strictGetOnly: true,
      followAgreementForms: false,
      revealSignupModals: true,
      artifacts: expect.objectContaining({
        enabled: true,
        screenshot: true,
        trace: true
      })
    }));
    expect(harness.browserAnalyze).toHaveBeenCalledWith("https://reddit.com/register");
    expect(harness.browserClose).toHaveBeenCalledOnce();
    expect(view.confidence).toBe("high");
    expect(view.screenshotPath).toBe("site-preparation/reddit-after-render.png");
    expect(view.tracePath).toBe("site-preparation/reddit-trace.zip");
    expect(view.diagnostics.route).toBe("test_ready");
    expect(harness.candidate?.analysis).toMatchObject({
      staticAnalysis: {
        confidence: "low",
        registrationMap: {
          blockers: expect.arrayContaining([expect.objectContaining({ type: "missing_registration_form" })])
        }
      },
      browserAnalysis: expect.objectContaining({
        status: "completed",
        registrationFormDetected: true
      }),
      registrationMap: {
        fields: {
          email: expect.objectContaining({ source: "detected" }),
          password: expect.objectContaining({ source: "detected" })
        },
        blockers: expect.not.arrayContaining([expect.objectContaining({ type: "missing_registration_form" })])
      },
      sitePreparation: {
        placementTypeHint: "profile",
        exampleUrl: "https://reddit.com/user/example",
        instruction: "Profile URL only",
        browserFallback: expect.objectContaining({
          status: "completed",
          screenshotPath: "site-preparation/reddit-after-render.png",
          tracePath: "site-preparation/reddit-trace.zip"
        })
      }
    });
    expect(harness.scenario?.schema).toMatchObject({
      registrationMap: {
        fields: {
          email: expect.objectContaining({ source: "detected" }),
          password: expect.objectContaining({ source: "detected" })
        }
      },
      sitePreparation: {
        placementTypeHint: "profile"
      }
    });
  });

  it("calls the browser analyzer when a verification title is detected", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult({
      ...missingFormAnalysis(),
      pageTitle: "Just a moment...",
      reason: "Checking your browser before accessing this site"
    }));
    browserAnalyzerFactoryMock.mockResolvedValueOnce(browserAnalyzer(intakeResult(browserNoFormAnalysis())));
    const harness = createServiceHarness();

    await harness.service.prepareSite({
      url: "https://challenge.example/register",
      targetUrl: "https://target.example/"
    });

    expect(browserAnalyzerFactoryMock).toHaveBeenCalledOnce();
    expect(harness.candidate?.analysis).toMatchObject({
      browserAnalysis: expect.objectContaining({
        registrationFormDetected: false
      })
    });
  });

  it("preserves a browser-proven blocker and next action when the browser still finds no form", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(missingFormAnalysis()));
    browserAnalyzerFactoryMock.mockResolvedValueOnce(browserAnalyzer(intakeResult(browserNoFormAnalysis())));
    const harness = createServiceHarness();

    const view = await harness.service.prepareSite({
      url: "https://nofom.example/register",
      targetUrl: "https://target.example/"
    });

    expect(view.blockers.join(" ")).toContain("No registration form was detected");
    expect(view.nextAction).toContain("manual retry");
    expect(harness.candidate?.analysis).toMatchObject({
      registrationMap: {
        blockers: expect.arrayContaining([expect.objectContaining({ type: "missing_registration_form" })])
      },
      sitePreparation: {
        browserFallback: expect.objectContaining({
          status: "completed"
        })
      }
    });
  });

  it("returns a view and sanitizes the message when browser analyzer throws", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(missingFormAnalysis()));
    const analyze = vi.fn(async () => {
      throw new Error("timeout password=super-secret cookie=session-token");
    });
    const close = vi.fn(async () => undefined);
    browserAnalyzerFactoryMock.mockResolvedValueOnce({ analyze, close });
    const harness = createServiceHarness();

    const view = await harness.service.prepareSite({
      url: "https://timeout.example/register",
      targetUrl: "https://target.example/"
    });

    expect(view.currentStage).toBe("Результат browser анализа");
    expect(view.blocker).toContain("Браузерное исследование завершилось ошибкой");
    expect(view.blocker).toContain("password=[redacted]");
    expect(view.blocker).toContain("cookie=[redacted]");
    expect(view.blocker).not.toContain("super-secret");
    expect(close).toHaveBeenCalledOnce();
  });

  it("treats browser timeout diagnostic responses as bounded failed results", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(missingFormAnalysis()));
    browserAnalyzerFactoryMock.mockResolvedValueOnce(browserAnalyzer(intakeResult({
      ...browserNoFormAnalysis(),
      browserAnalysis: {
        status: "failed",
        checkedAt: "2026-07-19T12:01:00.000Z",
        finalUrl: "https://timeout.example/register",
        error: { category: "timeout", message: "Browser intake page timeout after 1200ms" },
        artifacts: {
          screenshotPath: "site-preparation/timeout-error.png",
          tracePath: "site-preparation/timeout-trace.zip"
        }
      }
    })));
    const harness = createServiceHarness();

    const view = await harness.service.prepareSite({
      url: "https://timeout.example/register",
      targetUrl: "https://target.example/"
    });

    expect(view.blocker).toContain("Browser intake page timeout");
    expect(view.screenshotPath).toBe("site-preparation/timeout-error.png");
    expect(view.tracePath).toBe("site-preparation/timeout-trace.zip");
    expect(harness.candidate?.analysis).toMatchObject({
      sitePreparation: {
        browserFallback: expect.objectContaining({
          status: "failed"
        })
      }
    });
  });

  it("does not pass credentials or submit capability to the browser analyzer", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(missingFormAnalysis()));
    browserAnalyzerFactoryMock.mockResolvedValueOnce(browserAnalyzer(intakeResult(browserDetectedAnalysis())));
    const harness = createServiceHarness();

    await harness.service.prepareSite({
      url: "https://safe.example/register",
      targetUrl: "https://target.example/",
      anchor: "safe anchor"
    });

    const options = browserAnalyzerFactoryMock.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(JSON.stringify(options)).not.toMatch(/email|password|credential|submit/i);
    expect(options).toMatchObject({
      strictGetOnly: true,
      followAgreementForms: false
    });
  });

  it("creates an isolated preparation scenario for an already active Site", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(reliableAnalysis()));
    const harness = createServiceHarness();
    await harness.service.prepareSite({
      url: "https://active.example/register",
      targetUrl: "https://target.example/"
    });
    const activeScenario = harness.scenario;
    const activeSchema = {
      kind: "playwright_steps",
      steps: [{ action: "goto", url: "https://active.example/live-profile" }],
      success: { placedUrl: "{{placedUrl}}" }
    };
    harness.site.status = "active";
    harness.scenario.status = "active";
    harness.scenario.version = 7;
    harness.scenario.schema = activeSchema;

    analyzeMock.mockResolvedValueOnce(intakeResult(missingFormAnalysis("https://active.example/register")));
    browserAnalyzerFactoryMock.mockResolvedValueOnce(browserAnalyzer(intakeResult(browserDetectedAnalysis("https://active.example/signup"))));

    const view = await harness.service.prepareSite({
      url: "https://active.example/register",
      targetUrl: "https://target.example/",
      anchor: "VeriFlow target",
      placementTypeHint: "profile"
    });

    expect(view.diagnostics.candidateId).toBe(harness.candidate.id);
    expect(harness.candidate.scenarioId).not.toBe(activeScenario.id);
    expect(harness.scenario.status).toBe("candidate");
    expect(harness.scenario.version).toBe(8);
    expect(harness.scenario.schema).toMatchObject({
      registrationMap: {
        fields: {
          email: expect.objectContaining({ source: "detected" }),
          password: expect.objectContaining({ source: "detected" })
        }
      },
      sitePreparation: {
        placementTypeHint: "profile"
      }
    });
    expect(activeScenario).toMatchObject({
      id: "scenario-1",
      status: "active",
      schema: activeSchema
    });
  });

  it("forks an active scenario when ensuring preparation for an existing candidate", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(reliableAnalysis()));
    const harness = createServiceHarness();
    const intake = await harness.service.createSiteCandidateBatch({
      urls: ["https://active-existing.example/register"],
      targetUrl: "https://target.example/",
      source: "operator_ui"
    });
    const candidate = intake.candidates[0];
    const activeScenario = harness.scenario;
    const activeSchema = {
      kind: "playwright_steps",
      steps: [{ action: "goto", url: "https://active-existing.example/live-profile" }],
      success: { placedUrl: "{{placedUrl}}" }
    };
    harness.site.status = "active";
    harness.scenario.status = "active";
    harness.scenario.version = 4;
    harness.scenario.schema = activeSchema;

    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://active-existing.example/signup")));

    const view = await harness.service.prepareSite({
      url: "https://active-existing.example/signup",
      targetUrl: "https://target.example/",
      anchor: "VeriFlow target",
      placementTypeHint: "profile",
      siteId: candidate.siteId!,
      candidateId: candidate.id
    });

    expect(view.preparationReady).toBe(true);
    expect(harness.candidate.scenarioId).not.toBe(activeScenario.id);
    expect(harness.scenario.status).toBe("candidate");
    expect(harness.scenario.version).toBe(5);
    expect(activeScenario).toMatchObject({
      id: "scenario-1",
      status: "active",
      schema: activeSchema
    });
  });

  it("fails closed when an existing candidate belongs to a multi-candidate batch", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(reliableAnalysis()));
    const harness = createServiceHarness();
    const intake = await harness.service.createSiteCandidateBatch({
      urls: ["https://shared-batch.example/register"],
      targetUrl: "https://target.example/",
      source: "operator_ui"
    });
    const candidate = intake.candidates[0];
    harness.prisma.siteIntakeCandidate.count.mockResolvedValueOnce(2);

    await expect(harness.service.prepareSite({
      url: "https://shared-batch.example/register",
      targetUrl: "https://another-target.example/",
      siteId: candidate.siteId!,
      candidateId: candidate.id
    })).rejects.toThrow(
      "call POST /sites/prepare without siteId or candidateId to create an isolated preparation batch"
    );

    expect(analyzeMock).toHaveBeenCalledOnce();
    expect(harness.prisma.siteIntakeBatch.update).not.toHaveBeenCalled();
  });

  it("does not replace an apex registration bundle with an unproven www browser result", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult({
      ...missingFormAnalysis("https://reddit.com/register"),
      pageTitle: "Reddit"
    }));
    browserAnalyzerFactoryMock.mockResolvedValueOnce(browserAnalyzer(intakeResult(browserDetectedAnalysis("https://www.reddit.com/register/"))));
    const harness = createServiceHarness();

    const view = await harness.service.prepareSite({
      url: "https://reddit.com/register",
      targetUrl: "https://target.example/",
      placementTypeHint: "profile"
    });

    expect(browserAnalyzerFactoryMock).toHaveBeenCalledOnce();
    expect(view.finalUrl).toBe("https://www.reddit.com/register/");
    expect(view.findings).toEqual(expect.arrayContaining(["Registration form detected", "Email field: fallback", "Password field: fallback"]));
    expect(view.diagnostics.route).toBe("manual_retry");
  });
});

describe("site preparation Phase B registration confirmation", () => {
  it.each(["analysis", "admission", "registrationMap"] as const)(
    "blocks generic registration when %s declares NodeBB without an exact typed contract",
    async (markerLocation) => {
      const url = `https://nodebb-marker-${markerLocation.toLowerCase()}.example/register`;
      analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis(url)));
      const harness = createServiceHarness();
      const prepared = await harness.service.prepareSite({ url, targetUrl: "https://target.example/" });
      const analysis = harness.candidate.analysis as Record<string, any>;
      if (markerLocation === "analysis") analysis.engine = "nodebb";
      if (markerLocation === "admission") analysis.admission = { ...(analysis.admission ?? {}), engine: "NodeBB" };
      if (markerLocation === "registrationMap") analysis.registrationMap.engine = "nodebb";

      const view = await harness.service.getSitePreparationView(harness.candidate.id);
      expect(view.registration).toMatchObject({
        status: "needs_operator_input",
        canConfirm: false,
        canRetry: false,
        blockers: expect.arrayContaining([expect.stringContaining("exact_nodebb_contract_required")])
      });
      grantSiteMutationPermission(harness);
      await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
        registrationWriteConfirmed: true,
        termsAccepted: true,
        termsReference: `${url.replace(/\/register$/, "")}/terms`
      }, `idem-nodebb-marker-${markerLocation}`, "user-1")).rejects.toMatchObject({
        response: expect.objectContaining({ blockerCode: "exact_nodebb_contract_required" })
      });
      expect(harness.jobs).toHaveLength(0);
      expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
    }
  );

  it("fails closed for typed NodeBB until a fresh anonymous public profile is proved", async () => {
    const url = "https://forum.example/register";
    analyzeMock.mockResolvedValueOnce(intakeResult(exactNodebbAnalysis(url)));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url,
      targetUrl: "https://target.example/"
    });
    grantSiteMutationPermission(harness);

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://forum.example/register"
    }, "idem-nodebb-no-public-profile", "user-1")).rejects.toMatchObject({
      response: expect.objectContaining({
        family: "nodebb",
        reason: expect.stringContaining("Fresh anonymous nodebb public-profile preflight")
      })
    });
    expect(harness.jobs).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("rejects a forged NodeBB evidence reference even after public-profile proof", async () => {
    const url = "https://forum.example/register";
    const analysis = exactNodebbAnalysis(url);
    analysis.anonymousForumPublicProfilePreflight = {
      version: 1,
      family: "nodebb",
      status: "public",
      checkedAt: new Date().toISOString(),
      reason: "Exact member profile is readable in an anonymous GET-only session"
    };
    analyzeMock.mockResolvedValueOnce(intakeResult(analysis));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({ url, targetUrl: "https://target.example/" });
    grantSiteMutationPermission(harness);

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://forum.example/register"
    }, "idem-nodebb-forged-observation", "user-1")).rejects.toThrow("no matching immutable observation");
    expect(harness.jobs).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("rejects confirm-registration without an operator confirmation flag", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis()));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://phaseb.example/register",
      targetUrl: "https://target.example/"
    });

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      termsAccepted: true
    }, "idem-missing-confirm", "user-1")).rejects.toThrow("registrationWriteConfirmed=true is required");
  });

  it("requires an explicit reviewed terms page instead of treating the registration page as terms", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://explicit-terms.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://explicit-terms.example/register",
      targetUrl: "https://target.example/"
    });

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true
    }, "idem-missing-terms-reference", "user-1")).rejects.toThrow(
      "termsReference is required and must identify the explicitly reviewed terms page"
    );

    expect(harness.jobs).toHaveLength(0);
    expect(harness.auditEvents).toHaveLength(0);
  });

  it("rechecks single-candidate isolation inside the locked confirmation transaction", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://batch-race.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://batch-race.example/register",
      targetUrl: "https://target.example/"
    });
    harness.prisma.siteIntakeCandidate.count.mockResolvedValueOnce(2);

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://batch-race.example/terms"
    }, "idem-batch-race", "user-1")).rejects.toThrow(
      "Registration confirmation is allowed only for an isolated single-candidate batch"
    );

    expect(harness.jobs).toHaveLength(0);
    expect(harness.auditEvents).toHaveLength(0);
    expect(harness.queue.assertCanAcceptPlacementJobs).not.toHaveBeenCalled();
  });

  it("rejects a candidate identity swap after acquiring the confirmation locks", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://identity-race.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://identity-race.example/register",
      targetUrl: "https://target.example/"
    });
    const original = {
      ...harness.candidate,
      batch: harness.batch,
      site: harness.site,
      scenario: harness.scenario
    };
    harness.prisma.siteIntakeCandidate.findMany
      .mockResolvedValueOnce([original])
      .mockResolvedValueOnce([{ ...original, id: "candidate-raced" }]);

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://identity-race.example/terms"
    }, "idem-identity-race", "user-1")).rejects.toThrow(
      "Site preparation candidate or batch changed after confirmation started"
    );

    expect(harness.jobs).toHaveLength(0);
    expect(harness.auditEvents).toHaveLength(0);
  });

  it("rejects confirm-registration without a verified registration recipe", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult({
      ...browserDetectedAnalysis("https://norecipe.example/register"),
      registrationMap: {
        ...browserDetectedAnalysis("https://norecipe.example/register").registrationMap,
        fields: {}
      }
    }, { ...draftSchema(), steps: [] }));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://norecipe.example/register",
      targetUrl: "https://target.example/"
    });

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://norecipe.example/terms"
    }, "idem-no-recipe", "user-1")).rejects.toThrow();
    expect(harness.jobs).toHaveLength(0);
  });

  it("does not let operator confirmation create mutation permission evidence", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://no-permission.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://no-permission.example/register",
      targetUrl: "https://target.example/"
    });

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://no-permission.example/terms"
    }, "idem-no-permission", "user-1")).rejects.toThrow(
      "Active site permission evidence must be applied by an administrator before registration can be confirmed"
    );

    expect(harness.site.automationAllowed).toBe(false);
    expect(harness.site.permissionSource).toBeNull();
    expect(harness.permissionEvidence).toHaveLength(0);
    expect(harness.jobs).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("recovers a compatible failed generic fresh-login resume recipe for retry", async () => {
    const registrationUrl = "https://retry.example/register";
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis(registrationUrl), { steps: [] }));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: registrationUrl,
      targetUrl: "https://target.example/"
    });
    grantSiteMutationPermission(harness);
    const candidateId = harness.candidate.id;
    harness.jobs.push({
      id: "previous-registration-job",
      projectId: "previous-project",
      siteId: prepared.site!.id,
      purpose: "registration_probe",
      status: "manual_review",
      attempt: 1,
      maxAttempts: 1,
      emailAccountId: "email-1",
      selectionReason: `scenario_smoke:previous-registration-scenario;registration_probe:${candidateId}`,
      createdAt: new Date(Date.now() - 10 * 60_000),
      finishedAt: new Date(Date.now() - 5 * 60_000),
      scenario: {
        id: "previous-registration-scenario",
        schema: genericFreshLoginResumeSchema(registrationUrl)
      }
    });
    await harness.prisma.siteIntakeCandidate.update({
      where: { id: candidateId },
      data: {
        analysis: withSitePreparationRegistrationMetadata({
          ...harness.candidate.analysis,
          registrationProbe: {
            status: "failed",
            registrationAdapter: "generic_fresh_login_resume_v1",
            errorType: "auth",
            stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
            reason: "No usable login form for authenticated mapping"
          }
        }, {
          status: "registration_failed",
          jobId: "previous-registration-job",
          attemptCount: 1,
          blockerCode: "auth",
          blockerDetails: "No usable login form for authenticated mapping"
        })
      }
    });

    const view = await harness.service.retrySitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://retry.example/terms?mode=registration&token=must-not-persist#approval"
    }, "idem-retry-recovered", "user-1");

    const created = harness.jobs.at(-1);
    expect(created.id).not.toBe("previous-registration-job");
    expect(created.purpose).toBe("registration_probe");
    expect(created.emailAccountId).toBe("email-1");
    expect(view.registration.status).toBe("registration_queued");
    expect(harness.candidate.analysis.registrationProbe).toMatchObject({
      registrationAdapter: "generic_fresh_login_resume_v1",
      recoveredRecipeSource: "latest_compatible_failed_registration_job",
      resumeMode: "post_registration_auth_check",
      recipeSnapshot: {
        sourceAnalysisJobId: "previous-registration-job",
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
      }
    });
    const actions = harness.candidate.draftSchema.steps.map((step: Record<string, unknown>) => step.action);
    expect(actions).toEqual([
      "goto",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(JSON.stringify(harness.candidate.draftSchema)).not.toContain("registrationCheckpoint");
    expect(JSON.stringify(harness.candidate.draftSchema)).not.toContain("{{sitePassword}}");
    expect(view.registration).toMatchObject({
      termsAccepted: true,
      termsReference: "https://retry.example/terms?mode=registration",
      confirmedByUserId: "user-1"
    });
    expect(harness.auditEvents.at(-1)).toMatchObject({
      userId: "user-1",
      action: "site.preparation.registration_retried",
      metadata: expect.objectContaining({
        actorUserId: "user-1",
        idempotencyKey: "idem-retry-recovered",
        jobId: created.id,
        permissionEvidenceId: harness.permissionEvidence[0].id,
        termsReference: "https://retry.example/terms?mode=registration",
        secretMaterialIncluded: false
      })
    });
    expect(JSON.stringify(harness.auditEvents)).not.toContain("must-not-persist");
  });

  it("queues one registration-only Job, reserves one masked email, and keeps Site non-active", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phaseb.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://phaseb.example/register",
      targetUrl: "https://target.example/"
    });
    grantSiteMutationPermission(harness);

    const view = await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://phaseb.example/terms"
    }, "idem-confirm-1", "user-1");

    expect(view.registration.status).toBe("registration_queued");
    expect(view.registration.emailAccountMasked).toBe("op******@mail.example");
    expect(view.registration.jobId).toBe("job-1");
    expect(view.site?.status).not.toBe("active");
    expect(harness.jobs).toHaveLength(1);
    expect(harness.jobs[0]).toMatchObject({
      purpose: "registration_probe",
      emailAccountId: "email-1",
      targetLinkId: "target-link-1"
    });
    expect(harness.placements).toHaveLength(0);
    expect(harness.queue.addPlacementJob).toHaveBeenCalledOnce();
    expect(view.registration).toMatchObject({
      termsAccepted: true,
      termsReference: "https://phaseb.example/terms",
      confirmedByUserId: "user-1"
    });
    expect(harness.auditEvents).toEqual([
      expect.objectContaining({
        userId: "user-1",
        action: "site.preparation.registration_confirmed",
        entityId: harness.candidate.id,
        metadata: expect.objectContaining({
          actorUserId: "user-1",
          idempotencyKey: "idem-confirm-1",
          jobId: "job-1",
          permissionEvidenceId: harness.permissionEvidence[0].id,
          termsAccepted: true,
          termsReference: "https://phaseb.example/terms",
          secretMaterialIncluded: false
        })
      })
    ]);
    expect(JSON.stringify(harness.candidate?.analysis)).not.toMatch(/super-secret|email_secret_ref|cookie=session|captcha-token/i);
    expect(JSON.stringify(harness.auditEvents)).not.toMatch(/operator@mail\.example|email_secret_ref|sitePassword|captcha-token/i);
  });

  it("repeated confirm returns the active run without creating a duplicate Job or email lease", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://repeat.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://repeat.example/register",
      targetUrl: "https://target.example/"
    });
    grantSiteMutationPermission(harness);

    await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://repeat.example/terms"
    }, "idem-repeat-1", "user-1");
    const second = await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://repeat.example/terms-v2"
    }, "idem-repeat-2", "user-2");

    expect(second.registration.jobId).toBe("job-1");
    expect(second.registration).toMatchObject({
      confirmedByUserId: "user-1",
      termsReference: "https://repeat.example/terms"
    });
    expect(harness.candidate.analysis.sitePreparation.registration).toMatchObject({
      confirmedByUserId: "user-1",
      termsReference: "https://repeat.example/terms",
      idempotencyKey: "idem-repeat-1"
    });
    expect(harness.jobs).toHaveLength(1);
    expect(harness.resourceLeases.filter((lease: any) => lease.kind === "email")).toHaveLength(1);
    expect(harness.queue.addPlacementJob).toHaveBeenCalledOnce();
    expect(harness.auditEvents).toHaveLength(2);
    expect(harness.auditEvents[1]).toMatchObject({
      userId: "user-2",
      action: "site.preparation.registration_confirmation_replayed",
      entityId: harness.candidate.id,
      metadata: expect.objectContaining({
        actorUserId: "user-2",
        requestedIdempotencyKey: "idem-repeat-2",
        requestedTermsReference: "https://repeat.example/terms-v2",
        originalConfirmedByUserId: "user-1",
        originalIdempotencyKey: "idem-repeat-1",
        originalTermsReference: "https://repeat.example/terms",
        jobId: "job-1",
        permissionEvidenceId: harness.permissionEvidence[0].id,
        stateMutation: false,
        secretMaterialIncluded: false
      })
    });
  });

  it("routes one exact NodeBB pre-submit failure only through one identity-preserving retry", async () => {
    const url = "https://nodebb-retry-route.example/register";
    const analysis = exactNodebbAnalysis(url);
    analysis.anonymousForumPublicProfilePreflight = {
      version: 1,
      family: "nodebb",
      status: "public",
      checkedAt: new Date().toISOString(),
      reason: "Exact member profile is readable in an anonymous GET-only session"
    };
    analyzeMock.mockResolvedValueOnce(intakeResult(analysis));
    const harness = createServiceHarness();
    harness.prisma.siteObservation.findFirst.mockResolvedValue({ id: "observation-nodebb-site-preparation" });
    const prepared = await harness.service.prepareSite({ url, targetUrl: "https://target.example/" });
    grantSiteMutationPermission(harness);
    const terms = "https://nodebb-retry-route.example/terms";

    await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: terms
    }, "idem-nodebb-original", "user-1");

    const firstJob = harness.jobs[0];
    const originalEmailAccountId = firstJob.emailAccountId;
    const originalAssignedUsername = harness.candidate.analysis.registrationProbe.assignedUsername;
    expect(originalAssignedUsername).toMatch(/^[a-z0-9][a-z0-9._-]+$/i);

    firstJob.status = "dead_letter";
    firstJob.attempt = 1;
    firstJob.finishedAt = new Date("2026-07-22T16:00:00.000Z");
    harness.emailAccounts[0].status = "available";
    for (const lease of harness.resourceLeases) {
      lease.status = "released";
      lease.releasedAt = firstJob.finishedAt;
    }
    const markerTimeout = "locator.waitFor: Timeout 10000ms exceeded while waiting for locator('script[src*=\\'/assets/src/client/register.js\\']') to be visible";
    await harness.prisma.siteIntakeCandidate.update({
      where: { id: harness.candidate.id },
      data: {
        analysis: withSitePreparationRegistrationMetadata({
          ...harness.candidate.analysis,
          registrationProbe: {
            ...harness.candidate.analysis.registrationProbe,
            status: "failed",
            errorType: "timeout",
            stage: "playwright_steps:3:waitForSelector",
            reason: markerTimeout,
            automatedRetryCount: 0,
            assignedUsername: originalAssignedUsername
          }
        }, {
          status: "registration_failed",
          jobId: firstJob.id,
          projectId: firstJob.projectId,
          attemptCount: 1,
          blockerCode: "timeout",
          blockerDetails: markerTimeout
        })
      }
    });

    await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: terms
    }, "idem-nodebb-confirm-bypass", "user-2")).rejects.toThrow(
      "This Site already has a durable registration attempt"
    );
    expect(harness.jobs).toHaveLength(1);

    await harness.service.retrySitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: terms
    }, "idem-nodebb-only-retry", "user-2");

    const retryJob = harness.jobs[1];
    expect(harness.jobs).toHaveLength(2);
    expect(retryJob).toMatchObject({
      purpose: "registration_probe",
      siteId: firstJob.siteId,
      emailAccountId: originalEmailAccountId,
      maxAttempts: 1
    });
    expect(harness.candidate.analysis.registrationProbe).toMatchObject({
      status: "queued",
      automatedRetryCount: 1,
      assignedUsername: originalAssignedUsername
    });
    expect(harness.candidate.analysis.sitePreparation.registration).toMatchObject({
      status: "registration_queued",
      attemptCount: 2
    });

    retryJob.status = "dead_letter";
    retryJob.attempt = 1;
    retryJob.finishedAt = new Date("2026-07-22T16:05:00.000Z");
    await harness.prisma.siteIntakeCandidate.update({
      where: { id: harness.candidate.id },
      data: {
        analysis: withSitePreparationRegistrationMetadata({
          ...harness.candidate.analysis,
          registrationProbe: {
            ...harness.candidate.analysis.registrationProbe,
            status: "failed",
            errorType: "timeout",
            stage: "playwright_steps:3:waitForSelector",
            reason: markerTimeout,
            automatedRetryCount: 1
          }
        }, {
          status: "registration_failed",
          jobId: retryJob.id,
          projectId: retryJob.projectId,
          attemptCount: 2,
          blockerCode: "timeout",
          blockerDetails: markerTimeout
        })
      }
    });

    for (const action of [
      () => harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
        registrationWriteConfirmed: true,
        termsAccepted: true,
        termsReference: terms
      }, "idem-nodebb-confirm-after-retry", "user-3"),
      () => harness.service.retrySitePreparationRegistration(prepared.site!.id, {
        registrationWriteConfirmed: true,
        termsAccepted: true,
        termsReference: terms
      }, "idem-nodebb-second-retry", "user-3")
    ]) {
      await expect(action()).rejects.toThrow();
    }
    expect(harness.jobs).toHaveLength(2);
    expect(harness.queue.addPlacementJob).toHaveBeenCalledTimes(2);
  });

  it.each(["existing candidate", "new isolated candidate"])(
    "keeps the durable Site attempt gate after re-preparing an %s",
    async (mode) => {
      const url = "https://nodebb-reprepare-ledger.example/register";
      const exactAnalysis = () => {
        const value = exactNodebbAnalysis(url);
        value.anonymousForumPublicProfilePreflight = {
          version: 1,
          family: "nodebb",
          status: "public",
          checkedAt: new Date().toISOString(),
          reason: "Exact member profile is readable in an anonymous GET-only session"
        };
        return value;
      };
      analyzeMock.mockResolvedValueOnce(intakeResult(exactAnalysis()));
      const harness = createServiceHarness();
      harness.prisma.siteObservation.findFirst.mockResolvedValue({ id: "observation-nodebb-site-preparation" });
      const prepared = await harness.service.prepareSite({ url, targetUrl: "https://target.example/" });
      grantSiteMutationPermission(harness);
      const originalCandidateId = harness.candidate.id;

      await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
        registrationWriteConfirmed: true,
        termsAccepted: true,
        termsReference: "https://nodebb-reprepare-ledger.example/terms"
      }, "idem-nodebb-before-reprepare", "user-1");
      harness.jobs[0].status = "dead_letter";
      harness.jobs[0].attempt = 1;
      harness.jobs[0].finishedAt = new Date("2026-07-22T16:10:00.000Z");

      analyzeMock.mockResolvedValueOnce(intakeResult(exactAnalysis()));
      await harness.service.prepareSite({
        url,
        targetUrl: "https://target.example/changed",
        ...(mode === "existing candidate"
          ? { siteId: prepared.site!.id, candidateId: originalCandidateId }
          : {})
      });
      if (mode === "new isolated candidate") expect(harness.candidate.id).not.toBe(originalCandidateId);

      await expect(harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
        registrationWriteConfirmed: true,
        termsAccepted: true,
        termsReference: "https://nodebb-reprepare-ledger.example/terms"
      }, `idem-nodebb-after-reprepare-${mode}`, "user-2")).rejects.toThrow(
        "This Site already has a durable registration attempt"
      );
      expect(harness.jobs).toHaveLength(1);
      expect(harness.queue.addPlacementJob).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ["probeOnly", genericFreshLoginResumeSchema("https://internal-smoke.example/register")],
    ["mappingOnly", mappingSchema()]
  ])("never runs an internal %s scenario through the public single-smoke endpoint", async (_mode, schema) => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://internal-smoke.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://internal-smoke.example/register",
      targetUrl: "https://target.example/"
    });
    harness.site.automationAllowed = true;
    harness.site.executorType = "playwright";
    harness.scenario.schema = schema;

    await expect(harness.service.createScenarioSmoke(prepared.site!.id, harness.scenario.id, {
      targetUrl: "https://target.example/"
    })).rejects.toThrow(
      "Internal probe-only and mapping-only scenarios must be queued through their controlled preparation endpoints"
    );
    expect(harness.jobs).toHaveLength(0);
    expect(harness.resourceLeases).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("does not let re-preparation overwrite metadata for an active registration job", async () => {
    const url = "https://metadata-preserved.example/register";
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis(url)));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({ url, targetUrl: "https://target.example/" });
    grantSiteMutationPermission(harness);
    await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://metadata-preserved.example/terms"
    }, "idem-active-registration", "user-1");
    const before = readSitePreparationRegistration(harness.candidate.analysis);
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis(url)));

    await expect(harness.service.prepareSite({
      url,
      targetUrl: "https://target.example/changed",
      siteId: prepared.site!.id,
      candidateId: harness.candidate.id
    })).rejects.toThrow("blocked while its registration job is queued or running");

    expect(readSitePreparationRegistration(harness.candidate.analysis)).toEqual(before);
    expect(harness.jobs).toHaveLength(1);
    expect(harness.jobs[0]).toMatchObject({ id: before?.jobId, status: "queued" });
  });

  it("requires separate CAPTCHA approval before reserving mailbox or queueing registration", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(exactGenericRecaptchaAnalysis("https://captcha.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://captcha.example/register",
      targetUrl: "https://target.example/"
    });

    const view = await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://captcha.example/terms",
      captchaProvider: "capmonster"
    }, "idem-captcha-approval-required", "user-1");

    expect(view.registration.status).toBe("captcha_approval_required");
    expect(view.registration.canConfirm).toBe(false);
    expect(harness.jobs).toHaveLength(0);
    expect(harness.resourceLeases).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
    expect(captchaHealthMock).not.toHaveBeenCalled();
  });

  it("stops at provider-disabled status when CAPTCHA is approved but runtime policy is disabled", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult({
      ...browserDetectedAnalysis("https://captcha.example/register"),
      capabilities: {
        ...browserDetectedAnalysis("https://captcha.example/register").capabilities,
        captchaDetected: true
      },
      registrationMap: {
        ...browserDetectedAnalysis("https://captcha.example/register").registrationMap,
        blockers: [{ type: "captcha", severity: "manual_review", message: "CAPTCHA detected" }]
      }
    }));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://captcha.example/register",
      targetUrl: "https://target.example/"
    });

    const view = await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://captcha.example/terms",
      captchaSolveConfirmed: true,
      captchaProvider: "capmonster"
    }, "idem-captcha-disabled", "user-1");

    expect(view.registration.status).toBe("captcha_detected_provider_disabled");
    expect(view.registration.nextAction).toContain("CAPTCHA");
    expect(harness.jobs).toHaveLength(0);
    expect(harness.resourceLeases).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
    expect(captchaHealthMock).not.toHaveBeenCalled();
  });

  it("keeps CAPTCHA task creation hard-disabled even when the retired gate is enabled", async () => {
    process.env.URL_TO_ACTIVE_CAPTCHA_ENABLED = "true";
    process.env.URL_TO_ACTIVE_CAPTCHA_MAX_COST_USD = "0";
    analyzeMock.mockResolvedValueOnce(intakeResult(exactGenericRecaptchaAnalysis("https://budget.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://budget.example/register",
      targetUrl: "https://target.example/"
    });

    const view = await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://budget.example/terms",
      captchaSolveConfirmed: true,
      captchaProvider: "auto"
    }, "idem-captcha-budget", "user-1");

    expect(view.registration.status).toBe("captcha_detected_provider_disabled");
    expect(view.registration.blockers.join(" ")).toContain("CAPTCHA");
    expect(harness.jobs).toHaveLength(0);
    expect(harness.resourceLeases).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
    expect(captchaHealthMock).not.toHaveBeenCalled();
  });

  it("does not let retired CAPTCHA and fallback flags grant provider execution", async () => {
    process.env.URL_TO_ACTIVE_CAPTCHA_ENABLED = "true";
    process.env.URL_TO_ACTIVE_CAPTCHA_FALLBACK_ENABLED = "false";
    analyzeMock.mockResolvedValueOnce(intakeResult(exactGenericRecaptchaAnalysis("https://fallback.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://fallback.example/register",
      targetUrl: "https://target.example/"
    });
    grantSiteMutationPermission(harness);

    const view = await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://fallback.example/terms",
      captchaSolveConfirmed: true,
      captchaProvider: "auto"
    }, "idem-captcha-fallback", "user-1");
    const schema = harness.scenario.schema as { steps: Array<Record<string, unknown>> };
    const solveStep = schema.steps.find((step) => step.action === "solveCaptcha");

    expect(view.registration.status).toBe("captcha_detected_provider_disabled");
    expect(solveStep).toBeUndefined();
    expect(captchaHealthMock).not.toHaveBeenCalled();
    expect(harness.jobs).toHaveLength(0);
    expect(JSON.stringify(harness.candidate?.analysis)).not.toMatch(/super-secret|email_secret_ref|cookie=session|captcha-token|clientKey/i);
  });

  it("does not reach provider selection for Turnstile while CAPTCHA policy is hard-disabled", async () => {
    process.env.URL_TO_ACTIVE_CAPTCHA_ENABLED = "true";
    const analysis = exactGenericRecaptchaAnalysis("https://turnstile.example/register");
    analysis.registrationMap.genericExactRegistration.tokenCaptcha.kind = "turnstile";
    analysis.registrationMap.genericExactRegistration.tokenCaptcha.siteKeySelector = ".cf-turnstile[data-sitekey]";
    analysis.registrationMap.genericExactRegistration.tokenCaptcha.responseSelector = "input[name='cf-turnstile-response']";
    analyzeMock.mockResolvedValueOnce(intakeResult(analysis));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://turnstile.example/register",
      targetUrl: "https://target.example/"
    });

    const view = await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://turnstile.example/terms",
      captchaSolveConfirmed: true,
      captchaProvider: "capguru"
    }, "idem-turnstile-capguru", "user-1");

    expect(view.registration.status).toBe("captcha_detected_provider_disabled");
    expect(view.registration.blockers.join(" ")).toContain("CAPTCHA");
    expect(harness.jobs).toHaveLength(0);
    expect(harness.queue.addPlacementJob).not.toHaveBeenCalled();
    expect(captchaHealthMock).not.toHaveBeenCalled();
  });

  it("cancel-registration releases the active email lease and marks the run cancelled", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://cancel.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://cancel.example/register",
      targetUrl: "https://target.example/"
    });
    grantSiteMutationPermission(harness);
    await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://cancel.example/terms"
    }, "idem-cancel", "user-1");

    const cancelled = await harness.service.cancelSitePreparationRegistration(prepared.site!.id);

    expect(cancelled.registration.status).toBe("cancelled");
    expect(harness.jobs[0].status).toBe("cancelled");
    expect(harness.emailAccounts[0].status).toBe("available");
    expect(harness.resourceLeases.every((lease: any) => lease.status === "released")).toBe(true);
  });

  it("never releases registration resources while the browser worker is still running", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://running-cancel.example/register")));
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://running-cancel.example/register",
      targetUrl: "https://target.example/"
    });
    grantSiteMutationPermission(harness);
    await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://running-cancel.example/terms"
    }, "idem-running-cancel", "user-1");
    harness.jobs[0].status = "running";
    harness.jobs[0].attempt = 1;
    const leaseSnapshot = harness.resourceLeases.map((lease: any) => ({ ...lease }));
    const emailSnapshot = { ...harness.emailAccounts[0] };

    await expect(harness.service.cancelSitePreparationRegistration(prepared.site!.id)).rejects.toThrow(
      "A running registration cannot be cancelled safely"
    );
    expect(harness.jobs[0].status).toBe("running");
    expect(harness.resourceLeases).toEqual(leaseSnapshot);
    expect(harness.emailAccounts[0]).toEqual(emailSnapshot);
  });
});

describe("site preparation Phase C placement", () => {
  it("does not queue authenticated discovery before account_ready", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-blocked.example/register")));
    mappingSchemaMock.mockReturnValue(mappingSchema());
    const harness = createServiceHarness();
    const prepared = await harness.service.prepareSite({
      url: "https://phasec-blocked.example/register",
      targetUrl: "https://target.example/"
    });

    const view = await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-blocked");

    expect(view.placement.status).toBe("needs_operator_input");
    expect(view.placement.blockers.join(" ")).toContain("account_ready");
    expect(harness.jobs).toHaveLength(0);
    expect(harness.placements).toHaveLength(0);
  });

  it("queues one read-only authenticated discovery Job after account_ready and creates no Placement", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-discover.example/register")));
    mappingSchemaMock.mockReturnValue(mappingSchema());
    const harness = createServiceHarness();
    const prepared = await prepareAccountReady(harness, "https://phasec-discover.example/register");

    const view = await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-1");
    const repeated = await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-2");

    expect(view.placement.status).toBe("placement_discovery_queued");
    expect(repeated.placement.discoveryJobId).toBe(view.placement.discoveryJobId);
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_mapping")).toHaveLength(1);
    expect(harness.jobs.at(-1)).toMatchObject({
      purpose: "authenticated_mapping",
      emailAccountId: "email-1"
    });
    expect(harness.placements).toHaveLength(0);
  });

  it("does not queue repeated discovery after a placement surface is already ready", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-ready.example/register")));
    mappingSchemaMock.mockReturnValue(mappingSchema());
    const harness = createServiceHarness();
    const prepared = await preparePlacementReady(harness, "https://phasec-ready.example/register");

    const view = await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-after-ready");

    expect(view.placement.status).toBe("waiting_for_placement_confirmation");
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_mapping")).toHaveLength(0);
    expect(harness.queue.addPlacementJob).toHaveBeenCalledTimes(1);
  });

  it("does not queue repeated discovery when authenticated placement selectors are already observed", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-observed.example/register")));
    mappingSchemaMock.mockReturnValue(mappingSchema());
    const harness = createServiceHarness();
    const prepared = await prepareAccountReady(harness, "https://phasec-observed.example/register");
    harness.candidate.analysis = withSitePreparationPlacementMetadata({
      ...harness.candidate.analysis,
      authenticatedPlacementMap: {
        version: 1,
        status: "selectors_observed",
        profileUrl: "https://phasec.example/profile/demo",
        fields: {
          link: { selector: "#website", source: "authenticated_evidence" },
          description: { selector: "#bio", source: "authenticated_evidence" }
        },
        controls: { submit: { selector: "button[type='submit']", text: "Save" } },
        safety: "no_target_write_or_publication"
      }
    }, {
      status: "placement_discovery_ready",
      placementType: "profile"
    });

    await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-observed");

    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_mapping")).toHaveLength(0);
    expect(harness.placements).toHaveLength(0);
  });

  it("allows read-only rediscovery for stale CommentsA private home publicUrlPattern before placement", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://comments-fixture-a.example/profile/signup/")));
    mappingSchemaMock.mockReturnValue(mappingSchema());
    const harness = createServiceHarness();
    const prepared = await prepareAccountReady(harness, "https://comments-fixture-a.example/profile/signup/");
    harness.candidate.domain = "comments-fixture-a.example";
    harness.candidate.analysis = withSitePreparationPlacementMetadata({
      ...harness.candidate.analysis,
      registrationMap: exactCommentsARegistrationMap(),
      registrationProbe: {
        status: "registered",
        profileUrl: "https://comments-fixture-a.example/home/notifications/",
        assignedUsername: "commentsacsppaipax",
        evidence: { navigation: [] }
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          navigation: [
            { selector: ".nav__lnk", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" }
          ]
        }
      },
      authenticatedPlacementMap: {
        version: 1,
        status: "selectors_observed",
        profileUrl: "https://comments-fixture-a.example/home/settings/profile/",
        fields: {
          link: { selector: "#settings-website", label: "Website", source: "authenticated_evidence" },
          description: { selector: "#settings-bio", label: "Biography", source: "authenticated_evidence" }
        },
        controls: { submit: { selector: ".button-padding-wider", text: "Save", source: "authenticated_evidence" } },
        navigation: [],
        safety: "no_target_write_or_publication"
      }
    }, {
      status: "waiting_for_placement_confirmation",
      placementType: "profile",
      discoveryJobId: "job-stale-discovery",
      publicUrlPattern: "https://comments-fixture-a.example/home/settings/profile/"
    });

    const view = await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-commentsa-refresh");

    expect(view.placement.status).toBe("placement_discovery_queued");
    expect(view.placement.discoveryJobId).not.toBe("job-stale-discovery");
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_mapping")).toHaveLength(1);
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(0);
    expect(harness.placements).toHaveLength(0);
  });

  it("allows read-only rediscovery when observed selectors are blocked by missing public profile evidence", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-refresh.example/register")));
    mappingSchemaMock.mockReturnValue(mappingSchema());
    const harness = createServiceHarness();
    const prepared = await prepareAccountReady(harness, "https://phasec-refresh.example/register");
    harness.candidate.analysis = withSitePreparationPlacementMetadata({
      ...harness.candidate.analysis,
      authenticatedPlacementMap: {
        version: 1,
        status: "selectors_observed",
        profileUrl: "https://phasec.example/settings/profile",
        fields: {
          link: { selector: "#website", source: "authenticated_evidence" },
          description: { selector: "#bio", source: "authenticated_evidence" }
        },
        controls: { submit: { selector: "button[type='submit']", text: "Save profile" } },
        navigation: [],
        safety: "no_target_write_or_publication"
      }
    }, {
      status: "needs_operator_input",
      placementType: "profile",
      blockerCode: "unsupported_surface",
      blockerDetails: "Candidate lacks exact authenticated selectors or a supported content adapter."
    });

    const view = await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-refresh");

    expect(view.placement.status).toBe("placement_discovery_queued");
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_mapping")).toHaveLength(1);
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(0);
    expect(harness.placements).toHaveLength(0);
  });

  it("allows read-only rediscovery after a stale transient worker blocker with observed selectors", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-worker-retry.example/register")));
    mappingSchemaMock.mockReturnValue(mappingSchema());
    const harness = createServiceHarness();
    const prepared = await prepareAccountReady(harness, "https://phasec-worker-retry.example/register");
    harness.candidate.analysis = withSitePreparationPlacementMetadata({
      ...harness.candidate.analysis,
      authenticatedPlacementMap: {
        version: 1,
        status: "selectors_observed",
        profileUrl: "https://phasec.example/settings/profile",
        fields: {
          link: { selector: "#website", source: "authenticated_evidence" },
          description: { selector: "#bio", source: "authenticated_evidence" }
        },
        controls: { submit: { selector: "button[type='submit']", text: "Save profile" } },
        navigation: [],
        safety: "no_target_write_or_publication"
      }
    }, {
      status: "needs_operator_input",
      placementType: "profile",
      discoveryJobId: "job-stale-discovery",
      blockerCode: "worker_unhandled",
      blockerDetails: "EACCES: permission denied, mkdir '/app/artifacts/job-stale-discovery'"
    });

    const view = await harness.service.discoverSitePreparationPlacement(prepared.site!.id, {
      placementType: "profile"
    }, "idem-discovery-worker-retry");
    const placement = readSitePreparationPlacement(harness.candidate.analysis);

    expect(view.placement.status).toBe("placement_discovery_queued");
    expect(view.placement.discoveryJobId).not.toBe("job-stale-discovery");
    expect(placement).toMatchObject({
      status: "placement_discovery_queued"
    });
    expect(placement?.blockerCode).toBeNull();
    expect(placement?.blockerDetails).toBeNull();
    expect(placement?.placementJobId).toBeNull();
    expect(placement?.smokeJobId).toBeNull();
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_mapping")).toHaveLength(1);
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(0);
    expect(harness.placements).toHaveLength(0);
  });

  it("rejects placement confirmation without separate operator terms", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-confirm.example/register")));
    placementCanaryMock.mockReturnValue({ schema: placementSchema(), canaryMode: "profile" });
    const harness = createServiceHarness();
    const prepared = await preparePlacementReady(harness, "https://phasec-confirm.example/register");

    await expect(harness.service.confirmSitePreparationPlacement(prepared.site!.id, {
      placementWriteConfirmed: true
    }, "idem-placement-missing-terms")).rejects.toThrow("termsAccepted=true is required");
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(0);
  });

  it("keeps placement unsupported without an exact canary surface and does not create a placement job", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-unsupported.example/register")));
    const harness = createServiceHarness();
    const prepared = await preparePlacementReady(harness, "https://phasec-unsupported.example/register");

    const view = await harness.service.confirmSitePreparationPlacement(prepared.site!.id, {
      placementWriteConfirmed: true,
      termsAccepted: true,
      placementType: "profile"
    }, "idem-placement-unsupported");

    expect(view.placement.status).toBe("needs_operator_input");
    expect(view.placement.blockers).toContain("Candidate lacks exact authenticated selectors or a supported content adapter.");
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(0);
    expect(harness.placements).toHaveLength(0);
  });

  it("queues one authenticated placement Job after confirmation and returns existing job on repeated confirm", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-place.example/register")));
    placementCanaryMock.mockReturnValue({ schema: placementSchema(), canaryMode: "profile" });
    const harness = createServiceHarness();
    const prepared = await preparePlacementReady(harness, "https://phasec-place.example/register");

    const view = await harness.service.confirmSitePreparationPlacement(prepared.site!.id, {
      placementWriteConfirmed: true,
      termsAccepted: true,
      placementType: "profile"
    }, "idem-placement-1");
    const repeated = await harness.service.confirmSitePreparationPlacement(prepared.site!.id, {
      placementWriteConfirmed: true,
      termsAccepted: true,
      placementType: "profile"
    }, "idem-placement-2");

    expect(view.placement.status).toBe("placement_queued");
    expect(repeated.placement.placementJobId).toBe(view.placement.placementJobId);
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(1);
    expect(harness.jobs.at(-1)).toMatchObject({
      purpose: "authenticated_placement",
      targetLinkId: "target-link-2",
      emailAccountId: "email-1"
    });
    expect(harness.queue.addPlacementJob).toHaveBeenCalledTimes(2);
    expect(harness.placements).toHaveLength(0);
    expect(JSON.stringify(harness.candidate?.analysis)).not.toMatch(/super-secret|cookie=session|captcha-token|email_secret_ref/i);
  });

  it("uses the operator-selected placement surface when queueing the placement job", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://comments-fixture-a.example/profile/signup/")));
    const harness = createServiceHarness();
    const prepared = await prepareAccountReady(harness, "https://comments-fixture-a.example/profile/signup/");
    harness.candidate.domain = "comments-fixture-a.example";
    harness.candidate.analysis = withSitePreparationPlacementMetadata({
      ...harness.candidate.analysis,
      registrationMap: exactCommentsARegistrationMap(),
      registrationProbe: {
        status: "registered",
        profileUrl: "https://comments-fixture-a.example/home/settings/profile/",
        assignedUsername: "commentsacsppaipax",
        evidence: {
          navigation: [{ href: "https://comments-fixture-a.example/by/commentsacsppaipax/", text: "View profile" }]
        }
      },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          url: "https://comments-fixture-a.example/home/settings/profile/",
          navigation: [{ href: "https://comments-fixture-a.example/by/commentsacsppaipax/", text: "View profile" }]
        }
      },
      authenticatedPlacementMap: {
        version: 1,
        status: "selectors_observed",
        profileUrl: "https://comments-fixture-a.example/home/settings/profile/",
        fields: {
          link: { selector: "#settings-website", label: "Website", source: "authenticated_evidence" },
          description: { selector: "#settings-bio", label: "Biography", source: "authenticated_evidence" }
        },
        controls: { submit: { selector: ".button-padding-wider", text: "Save", source: "authenticated_evidence" } },
        navigation: [{ href: "https://comments-fixture-a.example/by/commentsacsppaipax/", text: "View profile" }],
        safety: "no_target_write_or_publication"
      }
    }, {
      status: "placement_failed",
      placementType: "profile",
      compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
      placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY
    });

    const initialView = await harness.service.getSitePreparationViewForSite(prepared.site!.id);
    const about = initialView.placement.surfaceCandidates.find((candidate: any) => candidate.surfaceType === "about");
    expect(about).toMatchObject({ fieldSelector: "#settings-bio" });

    const selectedView = await harness.service.selectSitePreparationPlacementSurface(prepared.site!.id, {
      surfaceCandidateId: about.id
    });
    expect(selectedView.placement.selectedSurfaceCandidateId).toBe(about.id);
    expect(selectedView.placement.canConfirm).toBe(true);

    placementCanaryMock.mockImplementation(({ analysis }) => {
      expect(readSitePreparationPlacement(analysis)?.selectedSurfaceCandidateId).toBe(about.id);
      return {
        schema: {
          kind: "playwright_steps",
          steps: [
            { action: "goto", url: "https://comments-fixture-a.example/home/settings/profile/" },
            { action: "fill", selector: "#settings-bio", value: "{{description}}\n\n{{plainUrl}}" },
            { action: "click", selector: ".button-padding-wider" },
            { action: "goto", url: "https://comments-fixture-a.example/by/commentsacsppaipax/about/" },
            { action: "saveCurrentUrl", saveAs: "placedUrl" }
          ],
          requiresCleanPublicVerification: true,
          placementSurfaceCandidateId: about.id,
          success: {
            profileUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
            placedUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/"
          }
        },
        canaryMode: "profile"
      };
    });

    const view = await harness.service.confirmSitePreparationPlacement(prepared.site!.id, {
      placementWriteConfirmed: true,
      termsAccepted: true,
      placementType: "profile"
    }, "idem-selected-about-placement");

    expect(view.placement.status).toBe("placement_queued");
    expect(JSON.stringify(harness.scenario.schema)).toContain("#settings-bio");
    expect(JSON.stringify(harness.scenario.schema)).not.toContain("#settings-website");
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(1);
    expect(harness.placements).toHaveLength(0);
  });

  it("blocks automatic retry when a profile Website field saves but does not render publicly", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-private-website.example/register")));
    const harness = createServiceHarness();
    const prepared = await preparePlacementReady(harness, "https://phasec-private-website.example/register");
    harness.candidate.analysis = withSitePreparationPlacementMetadata(harness.candidate.analysis, {
      status: "placement_failed",
      placementType: "profile",
      placementJobId: "job-failed-placement",
      smokeJobId: "job-failed-placement",
      confirmedByOperator: true,
      placementWriteConfirmed: true,
      termsAccepted: true,
      blockerCode: "validation",
      blockerDetails: "Placed URL does not publicly render the target link; Expected page content to contain https://example.com/",
      verificationStatus: "blocked"
    });

    const view = await harness.service.retrySitePreparationPlacement(prepared.site!.id, {
      placementWriteConfirmed: true,
      termsAccepted: true,
      placementType: "profile"
    }, "idem-placement-private-website");

    expect(view.placement.status).toBe("needs_operator_input");
    expect(view.placement.canRetry).toBe(false);
    expect(view.placement.blockers).toContain(surfaceValueSavedButNotPubliclyRenderedMessage("website"));
    expect(view.placement.compatibilityReason).toBe(SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON);
    expect(view.placement.placementCapability).toBe(PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY);
    expect(readSitePreparationPlacement(harness.candidate.analysis)).toMatchObject({
      blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON
    });
    expect(harness.jobs.filter((job: any) => job.purpose === "authenticated_placement")).toHaveLength(0);
    expect(harness.placements).toHaveLength(0);
    expect(harness.site.status).not.toBe("active");
  });

  it("projects stale Website private-only metadata as the selected About surface blocker", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-private-about.example/register")));
    const harness = createServiceHarness();
    const prepared = await preparePlacementReady(harness, "https://phasec-private-about.example/register");
    const aboutSurface = {
      id: "surface-about-1",
      surfaceType: "about",
      settingsUrl: "https://comments-fixture-a.example/home/settings/profile/",
      publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
      fieldSelector: "#settings-bio",
      saveSelector: ".button-padding-wider",
      fieldCapabilities: ["plain_url", "description_text"],
      requiresAnchorSupport: false,
      requiresDescription: true,
      writeRisk: "low",
      termsRisk: "low",
      confidence: "high",
      status: "requires_write_test",
      contractRevision: 1,
      discoveredAt: "2026-07-20T10:00:00.000Z"
    };
    harness.candidate.analysis = withSitePreparationPlacementMetadata({
      ...harness.candidate.analysis,
      placementSurfaceDiscovery: {
        version: 1,
        strategy: "generic_authenticated_profile_surface_v1",
        generatedAt: "2026-07-20T10:00:00.000Z",
        selectedCandidateId: aboutSurface.id,
        candidates: [aboutSurface]
      }
    }, {
      status: "placement_failed",
      placementType: "profile",
      selectedSurfaceCandidateId: aboutSurface.id,
      blockerCode: "profile_field_saved_but_not_publicly_rendered",
      blockerDetails: "Поле Website сохранено, но ссылка не отображается публично",
      compatibilityReason: "profile_field_saved_but_not_publicly_rendered",
      placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
      verificationStatus: "blocked"
    });

    const view = await harness.service.getSitePreparationViewForSite(prepared.site!.id);

    expect(view.placement.blockers).toContain(surfaceValueSavedButNotPubliclyRenderedMessage("about"));
    expect(view.placement.blockers).not.toContain("Поле Website сохранено, но ссылка не отображается публично");
    expect(view.placement.compatibilityReason).toBe(SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON);
    expect(view.placement.placementCapability).toBe(PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY);
    expect(view.placement.canRetry).toBe(false);
  });

  it("reconciles stale selected About private-only evidence under persisted policy", async () => {
    const previousPolicy = process.env.PLACEMENT_SUCCESS_POLICY;
    process.env.PLACEMENT_SUCCESS_POLICY = "persisted";
    try {
      analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-private-about-reconcile.example/register")));
      const harness = createServiceHarness();
      const prepared = await preparePlacementReady(harness, "https://phasec-private-about-reconcile.example/register");
      const aboutSurface = {
        id: "surface-about-1",
        surfaceType: "about",
        settingsUrl: "https://comments-fixture-a.example/home/settings/profile/",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        fieldSelector: "#settings-bio",
        saveSelector: ".button-padding-wider",
        fieldCapabilities: ["plain_url", "description_text"],
        requiresAnchorSupport: false,
        requiresDescription: true,
        writeRisk: "low",
        termsRisk: "low",
        confidence: "high",
        status: "requires_write_test",
        contractRevision: 1,
        discoveredAt: "2026-07-20T10:00:00.000Z"
      };
      harness.projects.push({
        id: "project-private-about",
        status: "running",
        targetLinks: [{ id: "target-link-private-about", url: "https://target.example/page", anchor: "VeriFlow target" }]
      });
      harness.jobs.push({
        id: "job-failed-about-placement",
        projectId: "project-private-about",
        siteId: prepared.site!.id,
        targetLinkId: "target-link-private-about",
        purpose: "authenticated_placement",
        status: "manual_review",
        selectionReason: `scenario_smoke:${harness.scenario.id};site_candidate:${harness.candidate.id};authenticated_placement:${harness.candidate.id}`,
        finalReason: "Placed URL does not publicly render the target link",
        fallbackAction: null,
        attempt: 1,
        createdAt: new Date("2026-07-20T10:10:00.000Z"),
        startedAt: new Date("2026-07-20T10:10:01.000Z"),
        finishedAt: new Date("2026-07-20T10:10:10.000Z")
      });
      harness.candidate.analysis = withSitePreparationPlacementMetadata({
        ...harness.candidate.analysis,
        placementSurfaceDiscovery: {
          version: 1,
          strategy: "generic_authenticated_profile_surface_v1",
          generatedAt: "2026-07-20T10:00:00.000Z",
          selectedCandidateId: aboutSurface.id,
          candidates: [aboutSurface]
        }
      }, {
        status: "placement_failed",
        placementType: "profile",
        placementJobId: "job-failed-about-placement",
        smokeJobId: "job-failed-about-placement",
        selectedSurfaceCandidateId: aboutSurface.id,
        confirmedByOperator: true,
        placementWriteConfirmed: true,
        termsAccepted: true,
        blockerCode: "profile_field_saved_but_not_publicly_rendered",
        blockerDetails: "Поле Website сохранено, но ссылка не отображается публично",
        compatibilityReason: "profile_field_saved_but_not_publicly_rendered",
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        verificationStatus: "blocked"
      });

      const before = await harness.service.getSitePreparationViewForSite(prepared.site!.id);
      expect(before.placement.canReconcilePersistedPlacement).toBe(true);
      expect(before.placement.placementPersistenceStatus).toBe("persisted_private_or_not_rendered");
      expect(before.placement.publicVisibilityStatus).toBe("not_publicly_rendered");

      const view = await harness.service.reconcileSitePreparationPersistedPlacement(
        prepared.site!.id,
        { placementPersistenceConfirmed: true },
        "idem-reconcile-private-about"
      );

      expect(harness.placements).toHaveLength(1);
      expect(harness.placements[0]).toMatchObject({
        status: "succeeded",
        siteId: prepared.site!.id,
        jobId: "job-failed-about-placement",
        placedUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        publicLinkClass: null
      });
      expect(harness.placements[0].publicLinkReason).toContain("surface=about");
      expect(harness.jobs.find((job: any) => job.id === "job-failed-about-placement")).toMatchObject({ status: "succeeded" });
      expect(harness.scenario.lastSmokeStatus).toBe("succeeded");
      expect(view.placement.status).toBe("ready_for_promotion");
      expect(view.placement.canPromote).toBe(true);
      expect(view.placement.companyInformationSaved).toBe(true);
      expect(view.placement.publiclyVisible).toBe(false);
      expect(view.placement.publicLinkVerified).toBe(false);
      expect(view.placement.publicLinkClass).toBe("none_or_not_public");
      expect(readSitePreparationPlacement(harness.candidate.analysis)).toMatchObject({
        status: "ready_for_promotion",
        surfaceType: "about",
        fieldSelector: "#settings-bio",
        placementPersistenceStatus: "persisted",
        publicVisibilityStatus: "not_publicly_rendered",
        publicLinkClass: "none_or_not_public"
      });
    } finally {
      if (previousPolicy === undefined) delete process.env.PLACEMENT_SUCCESS_POLICY;
      else process.env.PLACEMENT_SUCCESS_POLICY = previousPolicy;
    }
  });

  it("blocks hybrid persisted fallback while public surface candidates remain", async () => {
    const previousPolicy = process.env.PLACEMENT_SUCCESS_POLICY;
    process.env.PLACEMENT_SUCCESS_POLICY = "prefer_public_fallback_persisted";
    try {
      analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-hybrid-website-private.example/register")));
      const harness = createServiceHarness();
      const prepared = await preparePlacementReady(harness, "https://phasec-hybrid-website-private.example/register");
      harness.candidate.analysis = withSitePreparationPlacementMetadata({
        ...harness.candidate.analysis,
        ...commentsaPlacementAnalysis()
      }, {
        status: "placement_failed",
        placementType: "profile",
        placementJobId: "job-failed-website-placement",
        smokeJobId: "job-failed-website-placement",
        confirmedByOperator: true,
        placementWriteConfirmed: true,
        termsAccepted: true,
        blockerCode: "profile_field_saved_but_not_publicly_rendered",
        blockerDetails: "Поле Website сохранено, но ссылка не отображается публично",
        compatibilityReason: "profile_field_saved_but_not_publicly_rendered",
        placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
        surfaceType: "website",
        fieldSelector: "#settings-website",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://target.example/page",
        authenticatedPersisted: true,
        publicRendered: false,
        verificationStatus: "blocked"
      });

      const view = await harness.service.getSitePreparationViewForSite(prepared.site!.id);

      expect(view.placement.placementSuccessPolicy).toBe("prefer_public_fallback_persisted");
      expect(view.placement.placementOutcome).toBe("persisted_profile");
      expect(view.placement.canReconcilePersistedPlacement).toBe(false);
      expect(view.placement.publicCandidatesRemaining).toBeGreaterThan(0);
      expect(view.placement.blockers.join(" ")).toContain("Hybrid policy requires testing remaining public surface candidates");
      expect(harness.placements).toHaveLength(0);
    } finally {
      if (previousPolicy === undefined) delete process.env.PLACEMENT_SUCCESS_POLICY;
      else process.env.PLACEMENT_SUCCESS_POLICY = previousPolicy;
    }
  });

  it("reconciles hybrid persisted fallback after public surface candidates are exhausted", async () => {
    const previousPolicy = process.env.PLACEMENT_SUCCESS_POLICY;
    process.env.PLACEMENT_SUCCESS_POLICY = "prefer_public_fallback_persisted";
    try {
      analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-hybrid-private-about-reconcile.example/register")));
      const harness = createServiceHarness();
      const prepared = await preparePlacementReady(harness, "https://phasec-hybrid-private-about-reconcile.example/register");
      const baseAnalysis = {
        ...harness.candidate.analysis,
        ...commentsaPlacementAnalysis()
      };
      const websitePrivateSnapshot = discoverPlacementSurfaceCandidates({
        analysis: baseAnalysis,
        placement: {
          status: "placement_failed",
          placementType: "profile",
          blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
          compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
          placementCapability: PRIVATE_OR_NON_RENDERED_WEBSITE_CAPABILITY,
          surfaceType: "website",
          fieldSelector: "#settings-website",
          publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
          targetUrl: "https://target.example/page",
          authenticatedPersisted: true,
          publicRendered: false
        }
      });
      const aboutSurface = websitePrivateSnapshot.candidates.find((candidate: any) => candidate.surfaceType === "about");
      expect(aboutSurface).toMatchObject({ fieldSelector: "#settings-bio" });
      harness.projects.push({
        id: "project-hybrid-private-about",
        status: "running",
        targetLinks: [{ id: "target-link-hybrid-private-about", url: "https://target.example/page", anchor: "VeriFlow target" }]
      });
      harness.jobs.push({
        id: "job-failed-hybrid-about-placement",
        projectId: "project-hybrid-private-about",
        siteId: prepared.site!.id,
        targetLinkId: "target-link-hybrid-private-about",
        purpose: "authenticated_placement",
        status: "manual_review",
        selectionReason: `scenario_smoke:${harness.scenario.id};site_candidate:${harness.candidate.id};authenticated_placement:${harness.candidate.id}`,
        finalReason: "Placed URL does not publicly render the target link",
        fallbackAction: null,
        attempt: 1,
        createdAt: new Date("2026-07-20T10:10:00.000Z"),
        startedAt: new Date("2026-07-20T10:10:01.000Z"),
        finishedAt: new Date("2026-07-20T10:10:10.000Z")
      });
      harness.candidate.analysis = withSitePreparationPlacementMetadata({
        ...baseAnalysis,
        placementSurfaceDiscovery: {
          ...websitePrivateSnapshot,
          selectedCandidateId: aboutSurface!.id,
          candidates: websitePrivateSnapshot.candidates
        }
      }, {
        status: "placement_failed",
        placementType: "profile",
        placementJobId: "job-failed-hybrid-about-placement",
        smokeJobId: "job-failed-hybrid-about-placement",
        selectedSurfaceCandidateId: aboutSurface!.id,
        confirmedByOperator: true,
        placementWriteConfirmed: true,
        termsAccepted: true,
        blockerCode: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        blockerDetails: "About сохранён, но содержимое не отображается публично",
        compatibilityReason: SURFACE_VALUE_SAVED_BUT_NOT_PUBLICLY_RENDERED_REASON,
        placementCapability: PRIVATE_OR_NON_RENDERED_ABOUT_CAPABILITY,
        surfaceType: "about",
        fieldSelector: "#settings-bio",
        publicUrl: "https://comments-fixture-a.example/by/commentsacsppaipax/about/",
        targetUrl: "https://target.example/page",
        authenticatedPersisted: true,
        publicRendered: false,
        verificationStatus: "blocked"
      });

      const before = await harness.service.getSitePreparationViewForSite(prepared.site!.id);
      expect(before.placement.canReconcilePersistedPlacement).toBe(true);
      expect(before.placement.publicCandidatesRemaining).toBe(0);
      expect(before.placement.persistedFallbackSurfaceType).toBe("about");

      const view = await harness.service.reconcileSitePreparationPersistedPlacement(
        prepared.site!.id,
        { placementPersistenceConfirmed: true },
        "idem-reconcile-hybrid-private-about"
      );

      expect(harness.placements).toHaveLength(1);
      expect(view.placement.status).toBe("ready_for_promotion");
      expect(view.placement.placementSuccessPolicy).toBe("prefer_public_fallback_persisted");
      expect(view.placement.placementOutcome).toBe("persisted_profile");
      expect(view.placement.placementQuality).toBe("profile_only");
      expect(view.placement.fallbackUsed).toBe(true);
      expect(view.placement.publiclyVisible).toBe(false);
      expect(readSitePreparationPlacement(harness.candidate.analysis)).toMatchObject({
        status: "ready_for_promotion",
        placementSuccessPolicy: "prefer_public_fallback_persisted",
        placementOutcome: "persisted_profile",
        placementQuality: "profile_only",
        fallbackUsed: true,
        publicCandidatesExhausted: true,
        surfaceType: "about",
        publicLinkClass: "none_or_not_public"
      });
    } finally {
      if (previousPolicy === undefined) delete process.env.PLACEMENT_SUCCESS_POLICY;
      else process.env.PLACEMENT_SUCCESS_POLICY = previousPolicy;
    }
  });

  it("does not mark placement metadata cancelled when no discovery or placement job is active", async () => {
    analyzeMock.mockResolvedValueOnce(intakeResult(browserDetectedAnalysis("https://phasec-no-active-cancel.example/register")));
    const harness = createServiceHarness();
    const prepared = await preparePlacementReady(harness, "https://phasec-no-active-cancel.example/register");

    const view = await harness.service.cancelSitePreparationPlacement(prepared.site!.id);

    expect(view.placement.status).toBe("waiting_for_placement_confirmation");
    expect(readSitePreparationPlacement(harness.candidate.analysis)).toMatchObject({
      status: "waiting_for_placement_confirmation",
      discoveryJobId: "job-discovery"
    });
  });
});

function reliableAnalysis(): Record<string, any> {
  return {
    version: 3,
    analyzer: "test_static",
    confidence: "high",
    source: "html_fetch",
    httpStatus: 200,
    fetchedUrl: "https://example.com/register",
    pageTitle: "Register",
    capabilities: {
      registrationFormDetected: true,
      emailConfirmationLikely: false,
      profileUrlDetected: false,
      descriptionFieldDetected: false,
      linkFieldDetected: false,
      captchaDetected: false,
      botChallengeDetected: false,
      indexingBlockedDetected: false,
      publicPostingUnavailableDetected: false,
      authWallDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      entryUrl: "https://example.com/register",
      registrationUrl: "https://example.com/register",
      source: "html_fetch",
      confidence: "high",
      discoveredEntryLinks: [],
      fields: {
        email: { selector: "#email", kind: "email", required: true, source: "detected" },
        password: { selector: "#password", kind: "password", required: true, source: "detected" },
        description: { selector: "#bio", kind: "description", required: true, source: "fallback" },
        link: { selector: "#url", kind: "link", required: true, source: "fallback" }
      },
      postRegistration: {
        emailConfirmation: { status: "not_detected", instruction: "No email confirmation signal was detected." },
        profile: { status: "needs_discovery_after_registration", instruction: "Discover profile after registration." },
        placement: {
          strategy: "runtime_discovery",
          descriptionSelector: "#bio",
          linkSelector: "#url",
          publishSelector: "button[type='submit']",
          successCheck: "Assert anchor"
        }
      },
      blockers: [
        { type: "missing_description", severity: "warning", message: "Description field selector was not detected; draft uses a broad fallback selector." },
        { type: "missing_link", severity: "warning", message: "Link field selector was not detected; draft uses a broad fallback selector." }
      ],
      instructions: [],
      verification: {
        requiredPassedTests: 10,
        smokeRequired: true,
        promotionGate: "Candidate can be promoted only after tests."
      }
    },
    stages: [
      {
        stage: "registration",
        status: "form_detected",
        selectors: ["#email", "#password"],
        url: "https://example.com/register",
        evidence: ["test form"]
      },
      { stage: "email_confirmation", status: "not_detected", selectors: [] },
      { stage: "profile", status: "needs_discovery_after_registration", selectors: [] },
      { stage: "description_field", status: "draft_selector_created", selectors: ["#bio"] },
      { stage: "link_field", status: "draft_selector_created", selectors: ["#url"] }
    ],
    manualReviewRequired: false,
    reason: "test analysis"
  };
}

function draftSchema() {
  const registrationMap = reliableAnalysis().registrationMap;
  return {
    kind: "playwright_steps",
    mvp4Draft: true,
    analysisVersion: 1,
    analysisSource: "html_fetch",
    registrationMapVersion: 1,
    registrationMap,
    retryPolicy: {
      retryableErrorTypes: [],
      nonRetryableErrorTypes: []
    },
    steps: [
      { action: "goto", url: registrationMap.registrationUrl },
      { action: "fill", selector: "input[name='email']", value: "{{email}}" },
      { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" },
      { action: "fillIfVisible", selector: "input[name='username']", value: "{{uniqueUsername}}", timeoutMs: 2_000 },
      { action: "click", selector: "button[type='submit']" },
      { action: "registrationCheckpoint", timeoutMs: 30_000 }
    ],
    success: {
      placedUrl: "{{placedUrl}}"
    }
  } as any;
}

function genericFreshLoginResumeSchema(registrationUrl: string) {
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "generic_fresh_login_resume_v1",
    steps: [
      { action: "goto", url: registrationUrl },
      { action: "verifyFreshAuthenticatedSession", startUrl: registrationUrl, timeoutMs: 120_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-generic-fresh-login-resume" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

function missingFormAnalysis(url = "https://example.com/register"): Record<string, any> {
  return {
    ...reliableAnalysis(),
    confidence: "low",
    source: "url_fallback",
    fetchedUrl: url,
    pageTitle: "Register",
    capabilities: {
      ...reliableAnalysis().capabilities,
      registrationFormDetected: false
    },
    registrationMap: {
      ...reliableAnalysis().registrationMap,
      entryUrl: url,
      registrationUrl: url,
      source: "url_fallback",
      confidence: "low",
      fields: {
        email: { selector: "input[type='email']", kind: "email", required: true, source: "fallback" },
        password: { selector: "input[type='password']", kind: "password", required: true, source: "fallback" },
        description: { selector: "#bio", kind: "description", required: true, source: "fallback" },
        link: { selector: "#url", kind: "link", required: true, source: "fallback" }
      },
      blockers: [
        { type: "missing_registration_form", severity: "manual_review", message: "No registration form was detected in the fetched candidate page." },
        { type: "missing_email", severity: "manual_review", message: "Email field selector is fallback-only and must be confirmed by an operator." },
        { type: "missing_password", severity: "manual_review", message: "Password field selector is fallback-only and must be confirmed by an operator." }
      ]
    },
    stages: reliableAnalysis().stages.map((stage: Record<string, any>) => stage.stage === "registration"
      ? { ...stage, status: "needs_discovery", selectors: [], url }
      : stage),
    manualReviewRequired: true,
    reason: "static fallback"
  };
}

function browserDetectedAnalysis(url = "https://www.reddit.com/register/"): Record<string, any> {
  return {
    ...reliableAnalysis(),
    analyzer: "browser_site_intake",
    confidence: "high",
    fetchedUrl: url,
    pageTitle: "Sign up",
    registrationMap: {
      ...reliableAnalysis().registrationMap,
      entryUrl: url,
      registrationUrl: url,
      blockers: [],
      submit: {
        selector: "button[type='submit']",
        evidence: ["form method=post", `form action=${url}`]
      },
      fields: {
        email: { selector: "input[name='email']", kind: "email", required: true, source: "detected" },
        password: { selector: "input[name='password']", kind: "password", required: true, source: "detected" },
        username: { selector: "input[name='username']", kind: "username", required: false, source: "detected" },
        description: { selector: "#bio", kind: "description", required: true, source: "fallback" },
        link: { selector: "#url", kind: "link", required: true, source: "fallback" }
      }
    },
    stages: reliableAnalysis().stages.map((stage: Record<string, any>) => stage.stage === "registration"
      ? { ...stage, selectors: ["input[name='email']", "input[name='password']", "input[name='username']"], url }
      : stage),
    browserAnalysis: {
      status: "completed",
      checkedAt: "2026-07-19T12:00:00.000Z",
      finalUrl: url,
      title: "Sign up",
      httpStatus: 200,
      artifacts: {
        screenshotPath: "site-preparation/reddit-after-render.png",
        tracePath: "site-preparation/reddit-trace.zip"
      }
    }
  };
}

function exactNodebbAnalysis(url: string): Record<string, any> {
  const canonicalUrl = new URL(url).toString();
  return {
    ...browserDetectedAnalysis(canonicalUrl),
    analyzer: "mvp4_html_registration_map",
    engine: "nodebb",
    registrationMap: {
      ...browserDetectedAnalysis(canonicalUrl).registrationMap,
      registrationUrl: canonicalUrl,
      fields: {
        email: { selector: "#email", kind: "email", required: true, source: "detected" },
        username: { selector: "#username", kind: "username", required: true, source: "detected" },
        password: { selector: "#password", kind: "password", required: true, source: "detected" },
        passwordConfirmation: { selector: "#password-confirm", kind: "password_confirmation", required: true, source: "detected" }
      },
      submit: {
        selector: "#register",
        evidence: [
          "form component=register/local",
          "form method=post",
          `form action=${canonicalUrl}`,
          "nodebb marker=ajaxify-register-template",
          "nodebb marker=asset-nodebb-min",
          "nodebb standard registration form observed"
        ]
      },
      extendedRegistration: {
        kind: "nodebb_standard_registration_v1",
        engineMarkerSet: "modern_ajaxify",
        registrationUrl: canonicalUrl,
        registrationActionUrl: canonicalUrl,
        formSelector: "form[component='register/local']",
        emailSelector: "#email",
        usernameSelector: "#username",
        passwordSelector: "#password",
        passwordConfirmationSelector: "#password-confirm",
        submitSelector: "#register",
        observationEvidence: {
          observationId: "observation-nodebb-site-preparation",
          observationHash: `sha256:${"b".repeat(64)}`,
          analyzerVersion: "historical-added-registration-contract-audit-v1"
        }
      }
    }
  };
}

function exactGenericRecaptchaAnalysis(url = "https://captcha.example/register"): Record<string, any> {
  const observedAt = new Date().toISOString();
  const origin = new URL(url).origin;
  return {
    ...browserDetectedAnalysis(url),
    capabilities: {
      ...browserDetectedAnalysis(url).capabilities,
      captchaDetected: true,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      ...browserDetectedAnalysis(url).registrationMap,
      registrationUrl: url,
      fields: {
        email: { selector: "input[name='email']", kind: "email", required: true, source: "detected" },
        password: { selector: "input[name='password']", kind: "password", required: true, source: "detected" },
        username: { selector: "input[name='display_name']", kind: "username", required: false, source: "detected" },
        description: { selector: "#bio", kind: "description", required: true, source: "fallback" },
        link: { selector: "#url", kind: "link", required: true, source: "fallback" }
      },
      submit: { selector: "#signup-button", evidence: ["form id=login-form"] },
      blockers: [{ type: "captcha", severity: "manual_review", message: "reCAPTCHA widget observed" }],
      genericExactRegistration: {
        version: 1,
        kind: "generic_exact_registration_token_captcha_v2",
        captcha: "required",
        registrationUrl: url,
        observedUrl: url,
        observedAt,
        formSelector: "form#login-form",
        formAction: url,
        emailSelector: "input[name='email']",
        passwordSelector: "input[name='password']",
        passwordConfirmationSelector: null,
        usernameSelector: "input[name='display_name']",
        requiredCheckboxSelectors: ["input[name='age-declaration']", "input[name='tos']", "input[name='privacy-policy']"],
        submitSelector: "#signup-button",
        publicSurfaceExampleUrl: `${origin}/by/veriflow/about/`,
        tokenCaptcha: {
          version: 1,
          kind: "recaptcha_v2",
          siteKey: "recaptchaSiteKey123",
          siteKeySelector: "form#login-form .g-recaptcha[data-sitekey]",
          responseSelector: "form#login-form textarea[name='g-recaptcha-response']",
          observedAt,
          formHash: "1a2b3c4d5e6f7081"
        }
      }
    }
  };
}

function browserNoFormAnalysis(url = "https://example.com/register"): Record<string, any> {
  return {
    ...missingFormAnalysis(url),
    analyzer: "browser_site_intake",
    source: "html_fetch",
    fetchedUrl: url,
    browserAnalysis: {
      status: "completed",
      checkedAt: "2026-07-19T12:00:00.000Z",
      finalUrl: url,
      title: "Register",
      httpStatus: 200,
      artifacts: {
        screenshotPath: "site-preparation/no-form.png",
        tracePath: "site-preparation/no-form-trace.zip"
      }
    }
  };
}

function intakeResult(analysis: Record<string, any>, schemaOverride?: Record<string, any>) {
  return {
    analysis: analysis as never,
    draftSchema: {
      ...draftSchema(),
      ...schemaOverride,
      analysisSource: analysis.source,
      registrationMap: analysis.registrationMap
    }
  };
}

function browserAnalyzer(result: ReturnType<typeof intakeResult>) {
  lastBrowserAnalyze = vi.fn(async () => result);
  lastBrowserClose = vi.fn(async () => undefined);
  return { analyze: lastBrowserAnalyze, close: lastBrowserClose } as never;
}

async function prepareAccountReady(harness: ReturnType<typeof createServiceHarness>, url: string) {
  const prepared = await harness.service.prepareSite({
    url,
    targetUrl: "https://target.example/page",
    anchor: "VeriFlow target"
  });
  grantSiteMutationPermission(harness);
  await harness.service.confirmSitePreparationRegistration(prepared.site!.id, {
    registrationWriteConfirmed: true,
    termsAccepted: true,
    termsReference: new URL("/terms", url).toString()
  }, `idem-reg-${prepared.site!.id}`, "user-1");
  const registrationJob = harness.jobs.find((job: any) => job.purpose === "registration_probe");
  registrationJob.status = "succeeded";
  registrationJob.finishedAt = new Date("2026-07-19T13:00:00.000Z");
  harness.emailAccounts[0].status = "used";
  for (const lease of harness.resourceLeases) {
    if (lease.jobId === registrationJob.id) {
      lease.status = "released";
      lease.releasedAt = new Date("2026-07-19T13:00:00.000Z");
    }
  }
  harness.candidate.analysis = withSitePreparationRegistrationMetadata(harness.candidate.analysis, {
    status: "account_ready",
    confirmedByOperator: true,
    jobId: registrationJob.id,
    projectId: registrationJob.projectId,
    completedAt: "2026-07-19T13:00:00.000Z",
    nextAction: "Account ready for Phase C."
  });
  return prepared;
}

function grantSiteMutationPermission(harness: ReturnType<typeof createServiceHarness>) {
  const evidence = {
    id: `permission-admin-${harness.permissionEvidence.length + 1}`,
    siteId: harness.site.id,
    evidenceType: "written-permission",
    evidenceReference: "test-fixture:administrator-approved",
    registrySource: "test-fixture",
    registryDigest: `test-fixture-${harness.site.id}`,
    registryRow: 1,
    scope: ["content:publish", "automation:execute"],
    revokedAt: null,
    validUntil: null,
    createdAt: new Date("2026-07-19T11:30:00.000Z")
  };
  harness.site.permissionSource = "written-permission: test-fixture:administrator-approved";
  harness.permissionEvidence.push(evidence);
  return evidence;
}

async function preparePlacementReady(harness: ReturnType<typeof createServiceHarness>, url: string) {
  const prepared = await prepareAccountReady(harness, url);
  harness.candidate.analysis = withSitePreparationPlacementMetadata({
    ...harness.candidate.analysis,
    authenticatedPlacementMap: {
      version: 1,
      status: "selectors_observed",
      profileUrl: "https://phasec.example/profile/demo",
      fields: { link: { selector: "#website", source: "authenticated_evidence" } },
      controls: { submit: { selector: "button[type='submit']", text: "Save" } },
      safety: "no_target_write_or_publication"
    }
  }, {
    status: "waiting_for_placement_confirmation",
    placementType: "profile",
    discoveryJobId: "job-discovery",
    discoveredSurface: "selectors_observed: fields=link",
    publicUrlPattern: "https://phasec.example/profile/demo"
  });
  return prepared;
}

function mappingSchema() {
  return {
    kind: "playwright_steps",
    mappingOnly: true,
    steps: [
      { action: "goto", url: "https://phasec.example/account" },
      { action: "authenticateWithAssignedCredentials" },
      { action: "openAuthenticatedNavigation", text: "Edit Profile" },
      { action: "capturePostRegistrationEvidence" }
    ],
    success: { placedUrl: "{{placedUrl}}" }
  };
}

function placementSchema() {
  return {
    kind: "playwright_steps",
    steps: [
      { action: "goto", url: "https://phasec.example/account" },
      { action: "authenticateWithAssignedCredentials" },
      { action: "fill", selector: "#website", value: "{{targetUrl}}" },
      { action: "click", selector: "button[type='submit']" },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ],
    success: { profileUrl: "https://phasec.example/profile/demo", placedUrl: "https://phasec.example/profile/demo" }
  };
}

function exactCommentsARegistrationMap() {
  return {
    version: 1,
    mode: "registration",
    registrationUrl: "https://comments-fixture-a.example/profile/signup/",
    fields: {
      username: { selector: "input[name='display_name']", source: "detected" },
      email: { selector: "input[name='email']", source: "detected" },
      password: { selector: "input[name='password']", source: "detected" }
    },
    submit: { selector: "#signup-button", evidence: ["form id=login-form"] },
    genericExactRegistration: {
      version: 1,
      kind: "generic_exact_registration_token_captcha_v2",
      captcha: "required",
      registrationUrl: "https://comments-fixture-a.example/profile/signup/",
      observedUrl: "https://comments-fixture-a.example/profile/signup/",
      observedAt: "2026-07-20T09:00:00.000Z",
      formSelector: "form#login-form",
      formAction: "https://comments-fixture-a.example/profile/signup/",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      passwordConfirmationSelector: null,
      usernameSelector: "input[name='display_name']",
      requiredCheckboxSelectors: ["input[name='age-declaration']", "input[name='tos']", "input[name='privacy-policy']"],
      submitSelector: "#signup-button",
      publicSurfaceExampleUrl: "https://comments-fixture-a.example/by/veriflow/about/",
      tokenCaptcha: {
        version: 1,
        kind: "recaptcha_v2",
        siteKey: "site-key",
        siteKeySelector: "form#login-form .g-recaptcha[data-sitekey]",
        responseSelector: "form#login-form textarea[name='g-recaptcha-response']",
        observedAt: "2026-07-20T09:00:00.000Z",
        formHash: "hash"
      }
    }
  };
}

function commentsaPlacementAnalysis() {
  return {
    registrationProbe: {
      status: "registered",
      assignedUsername: "commentsacsppaipax",
      profileUrl: "https://comments-fixture-a.example/home/notifications/",
      evidence: {
        url: "https://comments-fixture-a.example/home/notifications/"
      }
    },
    authenticatedMapping: {
      status: "mapped",
      completedAt: "2026-07-20T12:00:00.000Z",
      evidence: {
        url: "https://comments-fixture-a.example/home/settings/profile/",
        fields: [
          { tag: "input", type: "text", name: "about", label: "Biography", selector: "#settings-bio" },
          { tag: "input", type: "text", name: "url", label: "Website", selector: "#settings-website" }
        ],
        navigation: [
          { selector: ".nav__lnk", text: "", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
          { selector: ".button-padding-wider", text: "Save" }
        ]
      }
    },
    authenticatedPlacementMap: {
      status: "selectors_observed",
      profileUrl: "https://comments-fixture-a.example/home/settings/profile/",
      fields: {
        description: { selector: "#settings-bio", name: "about", label: "Biography", source: "authenticated_evidence" },
        link: { selector: "#settings-website", name: "url", label: "Website", source: "authenticated_evidence" }
      },
      controls: {
        submit: { selector: ".button-padding-wider", text: "Save", source: "authenticated_evidence" }
      },
      navigation: [
        { selector: ".nav__lnk", href: "https://comments-fixture-a.example/by/commentsacsppaipax/" },
        { selector: ".button-padding-wider", text: "Save" }
      ],
      safety: "no_target_write_or_publication"
    }
  };
}

function createServiceHarness() {
  let batch: any = null;
  let site: any = null;
  let scenario: any = null;
  let candidate: any = null;
  const projects: any[] = [];
  const jobs: any[] = [];
  const placements: any[] = [];
  const resourceLeases: any[] = [];
  const permissionEvidence: any[] = [];
  const auditEvents: any[] = [];
  const emailAccounts: any[] = [
    {
      id: "email-1",
      email: "operator@mail.example",
      provider: "mail.example",
      status: "available",
      secretRef: "email_secret_ref",
      projectId: null,
      updatedAt: new Date("2026-07-19T11:00:00.000Z")
    }
  ];
  const ids = { batch: 0, site: 0, scenario: 0, candidate: 0, project: 0, job: 0, permission: 0 };
    const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    siteIntakeBatch: {
      update: vi.fn(async ({ data }) => {
        batch = { ...batch, ...data, updatedAt: new Date("2026-07-19T12:06:00.000Z") };
        return batch;
      })
    },
    site: {
      findUnique: vi.fn(async ({ include }) => {
        if (!site) return null;
        if (include?.scenarios) return { ...site, scenarios: scenario ? [scenario] : [] };
        return site;
      }),
      create: vi.fn(async ({ data }) => {
        site = {
          id: `site-${++ids.site}`,
          domain: data.domain,
          url: data.url,
          status: data.status,
          automationAllowed: data.automationAllowed,
          requiresCaptcha: data.requiresCaptcha ?? false,
          requiresProxy: data.requiresProxy ?? false,
          notes: data.notes ?? null,
          publicLinkClass: null,
          publicLinkReason: null,
          publicLinkVerifiedAt: null,
          publicLinkSourceJobId: null,
          permissionSource: null
          ,
          updatedAt: new Date("2026-07-19T12:04:00.000Z")
        };
        return site;
      }),
      update: vi.fn(async ({ data }) => {
        site = { ...site, ...data, updatedAt: new Date("2026-07-19T12:06:00.000Z") };
        return site;
      }),
      updateMany: vi.fn(async ({ data }) => {
        if (!site) return { count: 0 };
        site = { ...site, ...data, updatedAt: new Date("2026-07-19T12:06:00.000Z") };
        return { count: 1 };
      })
    },
    siteScenario: {
      findUnique: vi.fn(async ({ where, include }) => {
        if (!scenario || scenario.id !== where.id) return null;
        return include?.site ? { ...scenario, site } : scenario;
      }),
      create: vi.fn(async ({ data }) => {
        scenario = {
          id: `scenario-${++ids.scenario}`,
          ...data,
          version: data.version ?? ids.scenario,
          lastSmokeStatus: null,
          lastSmokeJobId: null,
          lastSmokeAt: null,
          lastSmokeMessage: null,
          site
        };
        return scenario;
      }),
      findFirst: vi.fn(async () => scenario ? { version: scenario.version ?? 1 } : null),
      findMany: vi.fn(async ({ where, select }) => {
        const ids = where?.id?.in ?? [];
        const rows = [
          scenario,
          ...jobs.map((job) => job.scenario).filter(Boolean)
        ].filter((row, index, all) => row && all.findIndex((candidate) => candidate?.id === row.id) === index);
        const selected = ids.length ? rows.filter((row) => ids.includes(row.id)) : rows;
        return selected.map((row) => select ? selectObject(row, select) : row);
      }),
      update: vi.fn(async ({ data }) => {
        scenario = { ...scenario, ...data };
        return scenario;
      }),
      updateMany: vi.fn(async ({ data }) => {
        if (!scenario) return { count: 0 };
        scenario = { ...scenario, ...data };
        return { count: 1 };
      })
    },
    siteIntakeCandidate: {
      create: vi.fn(async ({ data }) => {
        candidate = {
          id: `candidate-${++ids.candidate}`,
          ...data,
          queuedTests: 0,
          passedTests: 0,
          failedTests: 0,
          manualReviewTests: 0,
          updatedAt: new Date("2026-07-19T12:05:00.000Z")
        };
        return candidate;
      }),
      update: vi.fn(async ({ data }) => {
        candidate = { ...candidate, ...data, updatedAt: new Date("2026-07-19T12:06:00.000Z") };
        return candidate;
      }),
      findUnique: vi.fn(async ({ select }) => {
        const value = candidateWithRelations();
        if (!value || !select) return value;
        return selectObject(value, select);
      }),
      findMany: vi.fn(async () => candidate ? [candidateWithRelations()] : []),
      count: vi.fn(async () => candidate ? 1 : 0)
    },
    sitePermissionEvidence: {
      create: vi.fn(async ({ data }) => {
        const row = {
          id: `permission-${++ids.permission}`,
          revokedAt: null,
          validUntil: null,
          ...data
        };
        permissionEvidence.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }) => {
        if (where?.id) return permissionEvidence.find((row) => row.id === where.id) ?? null;
        return permissionEvidence.find((row) => row.siteId === site?.id) ?? null;
      })
    },
    siteObservation: {
      findFirst: vi.fn(async () => null)
    },
    project: {
      create: vi.fn(async ({ data }) => {
        const project = {
          id: `project-${++ids.project}`,
          number: data.number,
          targetUrl: data.targetUrl,
          requiredLinks: data.requiredLinks,
          priority: data.priority ?? 0,
          status: data.status ?? "draft",
          notes: data.notes ?? null,
          targetLinks: [
            {
              id: `target-link-${ids.project}`,
              projectId: `project-${ids.project}`,
              ...data.targetLinks.create
            }
          ]
        };
        projects.push(project);
        return project;
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        const project = projects.find((row) => row.id === where.id);
        if (project) Object.assign(project, data);
        return { count: project ? 1 : 0 };
      })
    },
    job: {
      create: vi.fn(async ({ data }) => {
        const job = {
          id: `job-${++ids.job}`,
          ...data,
          status: data.status ?? "queued",
          attempt: data.attempt ?? 0,
          createdAt: new Date("2026-07-19T12:07:00.000Z"),
          startedAt: null,
          finishedAt: null
        };
        jobs.push(job);
        return job;
      }),
      findFirst: vi.fn(async ({ where }) => findJob(where)),
      findMany: vi.fn(async ({ where, orderBy, take, select }) => {
        let selected = jobs.filter((job) => matchesJob(job, where));
        if (orderBy?.createdAt === "desc") selected = selected.sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
        if (typeof take === "number") selected = selected.slice(0, take);
        return selected.map((job) => select ? selectObject(job, select) : job);
      }),
      findUnique: vi.fn(async ({ where, include }) => {
        const job = jobs.find((row) => row.id === where.id) ?? null;
        if (!job || !include) return job;
        return {
          ...job,
          placement: placements.find((placement) => placement.jobId === job.id) ?? null,
          targetLink: projects.flatMap((project) => project.targetLinks).find((link) => link.id === job.targetLinkId) ?? null
        };
      }),
      update: vi.fn(async ({ where, data }) => {
        const job = jobs.find((row) => row.id === where.id);
        if (!job) return null;
        Object.assign(job, data);
        return job;
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        const selected = jobs.filter((job) => {
          if (where?.id && job.id !== where.id) return false;
          return true;
        });
        for (const job of selected) Object.assign(job, data);
        return { count: selected.length };
      })
    },
    resourceLease: {
      updateMany: vi.fn(async ({ where, data }) => {
        let count = 0;
        for (const lease of resourceLeases) {
          if (matchesLease(lease, where)) {
            Object.assign(lease, data);
            count += 1;
          }
        }
        return { count };
      }),
      findFirst: vi.fn(async ({ where }) => resourceLeases.find((lease) => matchesLease(lease, where)) ?? null),
      findMany: vi.fn(async ({ where, select }) =>
        resourceLeases
          .filter((lease) => matchesLease(lease, where))
          .map((lease) => select ? selectObject(lease, select) : lease)
      ),
      createMany: vi.fn(async ({ data }) => {
        for (const row of data) resourceLeases.push({ id: `lease-${resourceLeases.length + 1}`, status: "active", ...row });
        return { count: data.length };
      })
    },
    emailAccount: {
      findFirst: vi.fn(async ({ where }) => emailAccounts.find((account) => matchesEmail(account, where)) ?? null),
      findUnique: vi.fn(async ({ where, select }) => {
        const account = emailAccounts.find((row) => row.id === where.id) ?? null;
        return account && select ? selectObject(account, select) : account;
      }),
      update: vi.fn(async ({ where, data }) => {
        const account = emailAccounts.find((row) => row.id === where.id);
        if (!account) return null;
        Object.assign(account, data);
        return account;
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        const selected = emailAccounts.filter((account) => matchesEmail(account, where));
        for (const account of selected) Object.assign(account, data);
        return { count: selected.length };
      })
    },
    placement: {
      create: vi.fn(async ({ data }) => {
        placements.push(data);
        return data;
      }),
      findFirst: vi.fn(async ({ where }) => placements.find((placement) => matchesPlacement(placement, where)) ?? null),
      findUnique: vi.fn(async ({ where }) => placements.find((placement) => placement.jobId === where.jobId) ?? null),
      updateMany: vi.fn(async ({ where, data }) => {
        const selected = placements.filter((placement) => matchesPlacement(placement, where));
        for (const placement of selected) Object.assign(placement, data);
        return { count: selected.length };
      }),
      count: vi.fn(async ({ where }) => placements.filter((placement) => matchesPlacement(placement, where)).length)
    },
    auditEvent: {
      create: vi.fn(async ({ data }) => {
        const audit = { id: `audit-${auditEvents.length + 1}`, ...data };
        auditEvents.push(audit);
        return audit;
      })
    }
  };
  const prisma = {
    siteIntakeBatch: {
      create: vi.fn(async ({ data }) => {
        batch = { id: `batch-${++ids.batch}`, ...data };
        return batch;
      }),
      update: tx.siteIntakeBatch.update
    },
    siteIntakeCandidate: {
      create: tx.siteIntakeCandidate.create,
      update: tx.siteIntakeCandidate.update,
      findUnique: tx.siteIntakeCandidate.findUnique,
      findMany: tx.siteIntakeCandidate.findMany,
      count: tx.siteIntakeCandidate.count
    },
    site: tx.site,
    siteScenario: tx.siteScenario,
    sitePermissionEvidence: tx.sitePermissionEvidence,
    siteObservation: tx.siteObservation,
    project: tx.project,
    job: tx.job,
    resourceLease: tx.resourceLease,
    emailAccount: tx.emailAccount,
    placement: tx.placement,
    auditEvent: tx.auditEvent,
    $transaction: vi.fn(async (input) => typeof input === "function" ? input(tx) : Promise.all(input))
  };
  function candidateWithRelations() {
    if (!candidate) return null;
    return {
      ...candidate,
      batch,
      site,
      scenario
    };
  }
  function findJob(where: any) {
    return jobs.find((job) => matchesJob(job, where)) ?? null;
  }
  function matchesJob(job: any, where: any) {
    if (where?.id && job.id !== where.id) return false;
    if (where?.siteId && job.siteId !== where.siteId) return false;
    if (where?.purpose && job.purpose !== where.purpose) return false;
    if (where?.status?.in && !where.status.in.includes(job.status)) return false;
    if (where?.OR?.length) {
      return where.OR.some((entry: any) => {
        if (entry.id) return job.id === entry.id;
        if (entry.selectionReason?.contains) return String(job.selectionReason ?? "").includes(entry.selectionReason.contains);
        return false;
      });
    }
    if (where?.selectionReason?.contains && !String(job.selectionReason ?? "").includes(where.selectionReason.contains)) return false;
    return true;
  }
  const queue = {
    addPlacementJob: vi.fn(async () => undefined),
    assertCanAcceptPlacementJobs: vi.fn(async () => undefined)
  };
  const service = new SitesService(prisma as never, queue as never);
  return {
    service,
    prisma,
    queue,
    projects,
    jobs,
    placements,
    resourceLeases,
    permissionEvidence,
    auditEvents,
    emailAccounts,
    get batch() {
      return batch;
    },
    get site() {
      return site;
    },
    get scenario() {
      return scenario;
    },
    get candidate() {
      return candidate;
    },
    get browserAnalyze() {
      return lastBrowserAnalyze;
    },
    get browserClose() {
      return lastBrowserClose;
    }
  } as any;
}

function selectObject(value: any, select: Record<string, any>) {
  return Object.fromEntries(Object.keys(select).map((key) => [key, value[key]]));
}

function matchesLease(lease: any, where: any) {
  if (!where) return true;
  if (where.jobId && lease.jobId !== where.jobId) return false;
  if (where.kind && lease.kind !== where.kind) return false;
  if (where.resourceId && lease.resourceId !== where.resourceId) return false;
  if (where.status && lease.status !== where.status) return false;
  return true;
}

function matchesEmail(account: any, where: any) {
  if (!where) return true;
  if (typeof where.id === "string" && account.id !== where.id) return false;
  if (where.id?.notIn?.includes(account.id)) return false;
  if (where.status) {
    if (typeof where.status === "string" && account.status !== where.status) return false;
    if (where.status.in && !where.status.in.includes(account.status)) return false;
  }
  if (where.secretRef?.not === null && account.secretRef === null) return false;
  return true;
}

function matchesPlacement(placement: any, where: any) {
  if (!where) return true;
  if (where.jobId && placement.jobId !== where.jobId) return false;
  if (where.siteId && placement.siteId !== where.siteId) return false;
  if (where.placedUrl && placement.placedUrl !== where.placedUrl) return false;
  if (where.status && placement.status !== where.status) return false;
  if (where.publicLinkClass?.in && !where.publicLinkClass.in.includes(placement.publicLinkClass)) return false;
  if (where.job?.targetLink) {
    const targetLink = where.job.targetLink.is ?? where.job.targetLink;
    if (targetLink.url || targetLink.anchor !== undefined) {
      return true;
    }
  }
  return true;
}
