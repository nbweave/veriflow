import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError, diagnoseError } from "./error-diagnostics";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("diagnoseError", () => {
  it("recommends selector repair for selector failures", () => {
    const diagnostic = diagnoseError({
      stage: "profile",
      type: "timeout",
      message: "locator('#profile-description') not found while waiting for selector"
    });

    expect(diagnostic).toMatchObject({
      diagnosticClass: "selector_changed",
      repairRecommendation: "fix_selector",
      diagnosticsSource: "rule_based"
    });
  });

  it("keeps captcha failures in operator review", () => {
    const diagnostic = diagnoseError({
      stage: "registration",
      type: "captcha",
      message: "hCaptcha detected",
      context: { htmlFragment: "<div class='h-captcha'></div>" }
    });

    expect(diagnostic).toMatchObject({
      diagnosticClass: "captcha_or_bot_check",
      repairRecommendation: "manual_review",
      htmlFragment: "<div class='h-captcha'></div>"
    });
  });

  it("classifies transport failures separately from scenario logic", () => {
    const diagnostic = diagnoseError({
      stage: "goto",
      message: "net::ERR_PROXY_CONNECTION_FAILED"
    });

    expect(diagnostic).toMatchObject({
      diagnosticClass: "network_or_proxy",
      repairRecommendation: "retry_later"
    });
  });

  it("uses explicit MVP4 manual review codes before text heuristics", () => {
    expect(
      diagnoseError({
        stage: "playwright_steps:3:fill",
        message: "Visible target not found for fill: input[name='mail_login']",
        context: { manualReviewCode: "bad_registration_selector" }
      })
    ).toMatchObject({
      diagnosticClass: "bad_registration_selector",
      repairRecommendation: "fix_selector"
    });

    expect(
      diagnoseError({
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        message: "Could not discover profile placement fields after registration",
        context: { manualReviewCode: "auth_redirect", currentUrl: "https://www.epicgames.com/id/authorize" }
      })
    ).toMatchObject({
      diagnosticClass: "auth_redirect",
      repairRecommendation: "manual_review"
    });

    for (const [manualReviewCode, diagnosticClass, repairRecommendation] of [
      ["registration_captcha_deferred", "registration_captcha_deferred", "manual_review"],
      ["registration_email_confirmation_required", "registration_email_confirmation_required", "change_step"],
      ["registration_not_completed", "registration_not_completed", "change_step"],
      ["registration_login_failed", "registration_login_failed", "change_step"],
      ["registration_login_required", "registration_login_required", "change_step"],
      ["registration_unconfirmed", "registration_unconfirmed", "change_step"]
    ] as const) {
      expect(
        diagnoseError({
          stage: "playwright_steps:9:registrationCheckpoint",
          message: "Registration checkpoint failed",
          context: { manualReviewCode }
        })
      ).toMatchObject({ diagnosticClass, repairRecommendation, diagnosticsSource: "rule_based" });
    }

    expect(diagnoseError({
      stage: "playwright_steps:9:registrationCheckpoint",
      message: "CAPTCHA blocks registration completion",
      context: { manualReviewCode: "registration_captcha_deferred", captchaSolved: true }
    })).toMatchObject({
      diagnosticClass: "registration_captcha_solution_rejected",
      repairRecommendation: "change_step"
    });

    expect(
      diagnoseError({
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        message: "Could not discover profile placement fields after registration",
        context: {
          manualReviewCode: "profile_auth_captcha",
          profileBlockerUrl: "https://forum-fixture-d.example/home.php?mod=spacecp&ac=profile"
        }
      })
    ).toMatchObject({
      diagnosticClass: "profile_auth_captcha",
      repairRecommendation: "manual_review"
    });

    expect(
      diagnoseError({
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        message: "Could not discover profile placement fields after registration",
        context: { manualReviewCode: "profile_auth_required" }
      })
    ).toMatchObject({
      diagnosticClass: "profile_auth_required",
      repairRecommendation: "manual_review"
    });

    expect(
      diagnoseError({
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        message: "Could not discover profile placement fields after registration",
        context: { manualReviewCode: "registration_closed" }
      })
    ).toMatchObject({
      diagnosticClass: "registration_closed",
      repairRecommendation: "manual_review"
    });

    expect(
      diagnoseError({
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        message: "Could not discover profile placement fields after registration",
        context: { manualReviewCode: "no_profile_fields" }
      })
    ).toMatchObject({
      diagnosticClass: "no_profile_fields",
      repairRecommendation: "change_step"
    });
  });

  it("separates a public nofollow backlink from a missing backlink and CAPTCHA", () => {
    expect(diagnoseError({
      stage: "public_placement_verify",
      message: "Placed URL publicly renders the target link with nofollow rel",
      context: { manualReviewCode: "public_target_link_nofollow" },
      htmlFragment: "<script src='recaptcha.js'></script>"
    })).toMatchObject({
      diagnosticClass: "public_nofollow",
      repairRecommendation: "manual_review"
    });

    expect(diagnoseError({
      stage: "public_placement_verify",
      message: "Placed URL does not publicly render the target link",
      context: { manualReviewCode: "public_target_link_missing" }
    })).toMatchObject({
      diagnosticClass: "public_target_link_missing",
      repairRecommendation: "change_step"
    });
  });

  it("separates terminal profile discovery blockers from selector repair", () => {
    expect(
      diagnoseError({
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        message: "Could not discover profile placement fields after registration",
        context: {
          manualReviewCode: "no_profile_fields",
          htmlFragment: "<!doctype html><html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com</body></html>"
        }
      })
    ).toMatchObject({
      diagnosticClass: "profile_bot_challenge",
      repairRecommendation: "manual_review"
    });

    expect(
      diagnoseError({
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        message: "Could not discover profile placement fields after registration",
        context: {
          manualReviewCode: "no_profile_fields",
          htmlFragment: "<html><body><h1>Not Found</h1><p>The requested URL was not found on this server.</p></body></html>"
        }
      })
    ).toMatchObject({
      diagnosticClass: "profile_page_not_found",
      repairRecommendation: "manual_review"
    });

    expect(
      diagnoseError({
        stage: "playwright_steps:8:followPlacementInstructions",
        message: "Could not follow placement instructions",
        context: {
          manualReviewCode: "no_profile_fields",
          htmlFragment: "<html><body><title>Page Archived | Pluralsight</title><h1>Page Archived</h1></body></html>"
        }
      })
    ).toMatchObject({
      diagnosticClass: "profile_page_archived",
      repairRecommendation: "disable_site"
    });
  });

  it("keeps diagnostics deterministic even when legacy and canonical AI configuration is present", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const diagnostic = await classifyError(
      { stage: "profile", type: "runtime", message: "locator missing" },
      fakeConfig({
        OPENAI_API_KEY: "test-key",
        AI_PROVIDER_ENABLED: "true",
        ERROR_DIAGNOSTICS_PROVIDER: "openai",
        LEGACY_OPENAI_ERROR_DIAGNOSTICS_ENABLED: "true",
        OPENAI_ERROR_DIAGNOSTIC_MODEL: "test-model"
      }) as never
    );

    expect(diagnostic).toMatchObject({
      diagnosticClass: "selector_changed",
      repairRecommendation: "fix_selector",
      diagnosticsSource: "rule_based"
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not let OpenAI override explicit manual review codes", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                diagnosticClass: "authentication_required",
                repairRecommendation: "manual_review",
                repairRecommendationReason: "AI says auth"
              })
            }
          }
        ]
      })
    }));
    vi.stubGlobal("fetch", fetchMock);

    const diagnostic = await classifyError(
      {
        stage: "playwright_steps:8:discoverAndFillProfilePlacement",
        type: "manual_review",
        message: "Could not discover profile placement fields after registration",
        context: { manualReviewCode: "profile_auth_required" }
      },
      fakeConfig({
        OPENAI_API_KEY: "test-key",
        ERROR_DIAGNOSTICS_PROVIDER: "openai",
        LEGACY_OPENAI_ERROR_DIAGNOSTICS_ENABLED: "true"
      }) as never
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(diagnostic).toMatchObject({
      diagnosticClass: "profile_auth_required",
      repairRecommendation: "manual_review",
      diagnosticsSource: "rule_based"
    });
  });

  it("does not attempt OpenAI before returning rule-based transport diagnostics", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500 })));

    const diagnostic = await classifyError(
      { stage: "goto", message: "net::ERR_PROXY_CONNECTION_FAILED" },
      fakeConfig({
        OPENAI_API_KEY: "test-key",
        ERROR_DIAGNOSTICS_PROVIDER: "openai",
        LEGACY_OPENAI_ERROR_DIAGNOSTICS_ENABLED: "true"
      }) as never
    );

    expect(diagnostic).toMatchObject({
      diagnosticClass: "network_or_proxy",
      repairRecommendation: "retry_later",
      diagnosticsSource: "rule_based"
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

function fakeConfig(values: Record<string, string>) {
  return {
    get(key: string, defaultValue?: string) {
      return values[key] ?? defaultValue;
    }
  };
}
