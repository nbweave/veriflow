import { describe, expect, it } from "vitest";
import {
  classifySiteCandidateAnalysis,
  createSiteCandidateScanRow,
  deriveSiteCandidateRoute,
  deriveSiteCandidateStrictSignals,
  resolveSiteCandidateScanUrl,
  summarizeSiteCandidateScan
} from "./site-candidate-scan";
import type { SiteIntakeAnalysisResult } from "./site-intake-analysis";

describe("site candidate scan classification", () => {
  it("marks medium-confidence registration maps as promising when captcha is absent", () => {
    const result = analysisResult({
      confidence: "medium",
      blockers: ["missing_description", "missing_link"],
      fields: {
        email: "detected",
        password: "detected"
      }
    });

    expect(classifySiteCandidateAnalysis(result)).toBe("promising");
  });

  it("admits runtime-discovery candidates to registration while deferring placement mapping", () => {
    const row = createSiteCandidateScanRow({
      domain: "runtime-discovery.example",
      url: "https://runtime-discovery.example/",
      result: analysisResult({
        confidence: "medium",
        blockers: ["missing_description", "missing_link"],
        placementStrategy: "runtime_discovery",
        fields: {
          email: "detected",
          password: "detected"
        }
      }),
      durationMs: 42
    });

    expect(row.smokeReady).toBe(true);
    expect(row.productionSmokeReady).toBe(false);
    expect(row.route).toBe("test_ready");
  });

  it("marks high-confidence candidates as production smoke-ready when strict signals are absent", () => {
    const row = createSiteCandidateScanRow({
      domain: "submit.example",
      url: "https://submit.example/",
      result: analysisResult({
        confidence: "high",
        fields: {
          email: "detected",
          password: "detected",
          description: "detected",
          link: "detected"
        }
      }),
      durationMs: 42
    });

    expect(row.smokeReady).toBe(true);
    expect(row.productionSmokeReady).toBe(true);
  });

  it("keeps direct submission candidates out of the registration-only conveyor", () => {
    const row = createSiteCandidateScanRow({
      domain: "submit.example",
      url: "https://submit.example/add-listing",
      result: analysisResult({
        confidence: "high",
        mode: "direct_submission",
        blockers: ["missing_email", "missing_password"],
        fields: {
          description: "detected",
          link: "detected"
        }
      }),
      durationMs: 42
    });

    expect(row.smokeReady).toBe(false);
    expect(row.productionSmokeReady).toBe(false);
    expect(row.route).toBe("manual_retry");
  });

  it("rejects captcha candidates even when fields were detected", () => {
    const result = analysisResult({
      confidence: "medium",
      blockers: ["captcha"],
      fields: {
        email: "detected",
        password: "detected"
      }
    });

    expect(classifySiteCandidateAnalysis(result)).toBe("reject");
    expect(deriveSiteCandidateStrictSignals(result)).toEqual(["captcha"]);
  });

  it("keeps a noindex candidate eligible for placement-only verification", () => {
    const result = analysisResult({
      confidence: "high",
      fields: {
        email: "detected",
        password: "detected",
        description: "detected",
        link: "detected"
      },
      capabilities: {
        indexingBlockedDetected: true
      }
    });

    const row = createSiteCandidateScanRow({
      domain: "noindex.example",
      url: "https://noindex.example/",
      result,
      durationMs: 12
    });

    expect(classifySiteCandidateAnalysis(result)).toBe("promising");
    expect(row.smokeReady).toBe(true);
    expect(row.productionSmokeReady).toBe(true);
    expect(row.productionBlocked).toBe(false);
    expect(row.strictSignals).toEqual(["noindex"]);
    expect(row.route).toBe("test_ready");
  });

  it("marks low-confidence maps with registration links as review", () => {
    const result = analysisResult({
      confidence: "low",
      blockers: ["missing_registration_form", "missing_email", "missing_password"],
      entryLinks: ["https://example.com/signup"]
    });

    expect(classifySiteCandidateAnalysis(result)).toBe("review");
    expect(deriveSiteCandidateRoute(result.analysis).route).toBe("needs_browser_check");
  });

  it("routes captcha and bot challenge candidates to allowlist review", () => {
    const result = analysisResult({
      confidence: "medium",
      blockers: ["captcha"],
      capabilities: {
        botChallengeDetected: true
      },
      fields: {
        email: "detected",
        password: "detected"
      }
    });

    expect(deriveSiteCandidateRoute(result.analysis)).toMatchObject({
      route: "captcha_review"
    });
  });

  it("does not block a detected registration form merely because the landing page also has an auth wall", () => {
    const result = analysisResult({
      confidence: "medium",
      capabilities: { authWallDetected: true, registrationFormDetected: true },
      fields: { email: "detected", password: "detected" }
    });

    expect(deriveSiteCandidateRoute(result.analysis)).toMatchObject({ route: "test_ready" });
  });

  it("routes missing critical fields to manual retry", () => {
    const result = analysisResult({
      confidence: "low",
      blockers: ["missing_email", "missing_password"]
    });

    expect(deriveSiteCandidateRoute(result.analysis)).toMatchObject({
      route: "manual_retry"
    });
  });

  it("summarizes rows and returns selected classes", () => {
    const promising = createSiteCandidateScanRow({
      domain: "example.com",
      url: "https://example.com/",
      result: analysisResult({ confidence: "medium", fields: { email: "detected", password: "detected" } }),
      durationMs: 42
    });
    const rejected = createSiteCandidateScanRow({
      domain: "blocked.example",
      url: "https://blocked.example/",
      result: analysisResult({ confidence: "low", blockers: ["captcha"] }),
      durationMs: 43
    });

    expect(summarizeSiteCandidateScan([promising, rejected], new Set(["promising"]))).toEqual({
      scanned: 2,
      summary: {
        promising: 1,
        reject: 1
      },
      diagnostics: {
        smokeReady: 1,
        productionSmokeReady: 0,
        productionBlocked: 1,
        routes: {
          test_ready: 1,
          captcha_review: 1
        },
        blockers: {
          captcha: 1
        },
        strictSignals: {
          captcha: 1
        },
        byClass: {
          promising: {
            total: 1,
            smokeReady: 1,
            productionSmokeReady: 0,
            productionBlocked: 0,
            routes: {
              test_ready: 1
            },
            blockers: {},
            strictSignals: {},
            registrationLinkButNoForm: 0
          },
          reject: {
            total: 1,
            smokeReady: 0,
            productionSmokeReady: 0,
            productionBlocked: 1,
            routes: {
              captcha_review: 1
            },
            blockers: {
              captcha: 1
            },
            strictSignals: {
              captcha: 1
            },
            registrationLinkButNoForm: 0
          }
        },
        registrationLinkButNoForm: 0
      },
      selected: [promising]
    });
  });

  it("ignores submit URLs embedded in free-form notes when choosing the scan URL", () => {
    expect(
      resolveSiteCandidateScanUrl({
        domain: "site-fixture-a.example",
        url: "https://site-fixture-a.example/",
        notes: "examples=https://site-fixture-a.example/add-listing"
      })
    ).toBe("https://site-fixture-a.example/");
  });

  it("does not derive forum registration URLs from free-form workbook examples", () => {
    expect(
      resolveSiteCandidateScanUrl({
        domain: "framework-fixture.example",
        url: "https://framework-fixture.example/",
        notes: "example=https://forum.framework-fixture.example/member.php?action=profile&uid=82786"
      })
    ).toBe("https://framework-fixture.example/");

    expect(
      resolveSiteCandidateScanUrl({
        domain: "forum-fixture-c.example",
        url: "https://forum-fixture-c.example/",
        notes: "example=https://forum-fixture-c.example/viewtopic.php?f=18&t=341896"
      })
    ).toBe("https://forum-fixture-c.example/");

    expect(
      resolveSiteCandidateScanUrl({
        domain: "site-fixture-b.example",
        url: "https://site-fixture-b.example/",
        notes: "example=https://site-fixture-b.example/user/demo-profile/"
      })
    ).toBe("https://site-fixture-b.example/");

    expect(
      resolveSiteCandidateScanUrl({
        domain: "recipe-fixture-a.example",
        url: "https://recipe-fixture-a.example/",
        notes: "example=https://recipe-fixture-a.example/members/profile/sample-brand/1628301/"
      })
    ).toBe("https://recipe-fixture-a.example/");
  });

  it("repairs a legacy generated registration URL before browser analysis", () => {
    expect(
      resolveSiteCandidateScanUrl({
        domain: "example.org",
        url: "https://example.org/index.php?do=register",
        notes: "MVP4 candidate scanner created a draft schema for testing."
      })
    ).toBe("https://example.org/");

    expect(
      resolveSiteCandidateScanUrl({
        domain: "example.org",
        url: "https://example.org/index.php?do=register",
        notes: "previous scan=https://example.org/index.php?do=register"
      })
    ).toBe("https://example.org/");
  });
});

function analysisResult(input: {
  confidence: "high" | "medium" | "low";
  blockers?: string[];
  entryLinks?: string[];
  fields?: Record<string, "detected" | "fallback">;
  placementStrategy?: "detected_selectors" | "runtime_discovery";
  capabilities?: Partial<SiteIntakeAnalysisResult["analysis"]["capabilities"]>;
  mode?: "registration" | "direct_submission";
}): SiteIntakeAnalysisResult {
  const fields = Object.fromEntries(
    Object.entries(input.fields ?? {}).map(([key, source]) => [
      key,
      {
        selector: `#${key}`,
        kind: key,
        required: true,
        source
      }
    ])
  );

  return {
    analysis: {
      version: 3,
      analyzer: "test",
      confidence: input.confidence,
      source: "html_fetch",
      fetchedUrl: "https://example.com/",
      registrationMap: {
        version: 1,
        mode: input.mode ?? "registration",
        entryUrl: "https://example.com/",
        registrationUrl: "https://example.com/signup",
        source: "html_fetch",
        confidence: input.confidence,
        discoveredEntryLinks: (input.entryLinks ?? []).map((url) => ({ url, evidence: url })),
        fields,
        postRegistration: {
          emailConfirmation: { status: "not_detected", instruction: "none" },
          profile: { status: "needs_discovery_after_registration", instruction: "discover" },
          placement: {
            strategy: input.placementStrategy,
            descriptionSelector: "#description",
            linkSelector: "#link",
            publishSelector: "button",
            successCheck: "anchor"
          }
        },
        blockers: (input.blockers ?? []).map((type) => ({ type, severity: "manual_review", message: type })) as never,
        instructions: [],
        verification: {
          requiredPassedTests: 10,
          smokeRequired: true,
          promotionGate: "tests"
        }
      },
      stages: [],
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
        unsupportedRequiredFieldDetected: false,
        ...input.capabilities
      },
      manualReviewRequired: false,
      reason: "test"
    },
    draftSchema: {
      kind: "playwright_steps",
      mvp4Draft: true,
      analysisVersion: 3,
      analysisSource: "html_fetch",
      registrationMapVersion: 1,
      registrationMap: {} as never,
      retryPolicy: {
        retryableErrorTypes: [],
        nonRetryableErrorTypes: []
      },
      steps: [],
      success: {
        placedUrl: "{{placedUrl}}"
      }
    }
  };
}
