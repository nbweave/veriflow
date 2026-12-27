import { describe, expect, it } from "vitest";
import {
  buildRegistrationRecipeSnapshot,
  recoverGenericRegistrationRecipeForRetry
} from "./registration-recipe-recovery";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";

const TEST_NOW = new Date("2026-07-21T04:00:00.000Z");

describe("generic registration recipe recovery", () => {
  it("recovers a compatible failed generic fresh-login resume job schema", () => {
    const result = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", failedGenericProbe()),
      currentSchema: null,
      previousJobs: [
        previousJob({
          id: "job-1",
          siteId: "site-1",
          candidateId: "candidate-1",
          schema: genericResumeSchema("https://site.example/register")
        })
      ]
    });

    expect(result.canQueue).toBe(true);
    expect(result.source).toBe("latest_compatible_failed_registration_job");
    expect(result.resumeMode).toBe("post_registration_auth_check");
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.plannedSteps.map((step) => step.split(" ")[0])).toEqual([
      "goto",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(JSON.stringify(result.schema)).not.toContain("registrationCheckpoint");
    expect(JSON.stringify(result.schema)).not.toContain("{{sitePassword}}");
  });

  it("blocks a previous job from another candidate or site", () => {
    const result = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", failedGenericProbe()),
      currentSchema: null,
      previousJobs: [
        previousJob({
          id: "job-1",
          siteId: "site-2",
          candidateId: "candidate-2",
          schema: genericResumeSchema("https://site.example/register")
        })
      ]
    });

    expect(result.canQueue).toBe(false);
    expect(result.blockerCode).toBe("registration_recipe_incompatible");
  });

  it("blocks a stale incompatible registration URL", () => {
    const result = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", failedGenericProbe()),
      currentSchema: null,
      previousJobs: [
        previousJob({
          id: "job-1",
          siteId: "site-1",
          candidateId: "candidate-1",
          schema: genericResumeSchema("https://other.example/register")
        })
      ]
    });

    expect(result.canQueue).toBe(false);
    expect(result.blockerCode).toBe("registration_recipe_incompatible");
    expect(result.blockerDetails).toContain("start URL");
  });

  it("transforms a full registration schema into auth-resume steps after post-registration auth failure", () => {
    const result = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", failedGenericProbe()),
      currentSchema: null,
      previousJobs: [
        previousJob({
          id: "job-1",
          siteId: "site-1",
          candidateId: "candidate-1",
          schema: fullRegistrationSchema("https://site.example/register")
        })
      ]
    });

    expect(result.canQueue).toBe(true);
    expect(result.resumeMode).toBe("post_registration_auth_check");
    expect(result.plannedSteps.map((step) => step.split(" ")[0])).toEqual([
      "goto",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ]);
    expect(JSON.stringify(result.schema)).not.toContain("#submit-registration");
    expect(JSON.stringify(result.schema)).not.toContain("registrationCheckpoint");
  });

  it("preserves exact login resume mode when the previous verify step has an exact login contract", () => {
    const result = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", failedGenericProbe()),
      currentSchema: null,
      previousJobs: [
        previousJob({
          id: "job-1",
          siteId: "site-1",
          candidateId: "candidate-1",
          schema: genericResumeSchema("https://site.example/login", {
            authenticatedLoginContract: {
              loginEntryUrl: "https://site.example/login",
              identifierSelector: "#login-email",
              passwordSelector: "#login-password",
              submitSelector: "#login-submit"
            }
          })
        })
      ]
    });

    expect(result.canQueue).toBe(true);
    expect(result.resumeMode).toBe("exact_login_resume");
    expect(JSON.stringify(result.schema)).toContain("#login-email");
  });

  it("redacts secret-like keys from immutable snapshots", () => {
    const snapshot = buildRegistrationRecipeSnapshot({
      schema: genericResumeSchema("https://site.example/login", {
        authenticatedLoginContract: {
          loginEntryUrl: "https://site.example/login",
          passwordSelector: "#password",
          clientKey: "provider-secret",
          captchaResponseToken: "captcha-token"
        }
      }),
      source: "latest_compatible_failed_registration_job",
      sourceAnalysisJobId: "job-1",
      resumeMode: "exact_login_resume",
      observedAt: new Date("2026-07-21T04:00:00.000Z")
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("provider-secret");
    expect(serialized).not.toContain("captcha-token");
    expect(serialized).toContain("[redacted]");
  });

  it("does not recover a second or post-submit NodeBB registration from a persisted snapshot", () => {
    for (const registrationProbe of [
      {
        status: "failed",
        registrationAdapter: "nodebb_standard_registration_v1",
        errorType: "timeout",
        stage: "playwright_steps:3:waitForSelector",
        reason: "locator.waitFor timed out for script[src*='/assets/src/client/register.js']",
        automatedRetryCount: 1
      },
      {
        status: "failed",
        registrationAdapter: "nodebb_standard_registration_v1",
        errorType: "network",
        stage: "playwright_steps:13:click",
        reason: "Connection closed after submit",
        automatedRetryCount: 0
      }
    ]) {
      const result = recoverRecipe({
        candidate: candidate("candidate-1", "site-1", {
          registrationMap: { registrationUrl: "https://site.example/register" },
          registrationProbe,
          sitePreparation: {
            registration: {
              recipeSnapshot: buildRegistrationRecipeSnapshot({
                schema: fullRegistrationSchema("https://site.example/register"),
                source: "current_verified_candidate_analysis"
              })
            }
          }
        }),
        currentSchema: fullRegistrationSchema("https://site.example/register"),
        previousJobs: []
      });

      expect(result.canQueue).toBe(false);
      expect(result.blockerCode).toBe("registration_recipe_incompatible");
      expect(result.blockerDetails).toContain("one-shot");
    }
  });

  it("preserves the exact one-shot SortableBoard activation-resend recipe and blocks a fourth phase", () => {
    const analysis = {
      workbookInstructionEvidence: {
        registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
      },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/ucp.php?mode=register",
        fields: {}
      },
      registrationProbe: {
        status: "failed",
        registrationAdapter: "phpbb3_sortable_board_activation_resume_v2",
        reason: "Magic link not found",
        errorType: "timeout",
        stage: "playwright_steps:1:waitForEmailLink",
        screenshotPath: "/app/artifacts/job/screenshot.png",
        assignedUsername: "sortable_board_resume_user"
      }
    };
    const currentSchema = buildRegistrationProbeSchemaFromAnalysis(analysis);
    const result = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", analysis),
      currentSchema,
      previousJobs: []
    });

    expect(result).toMatchObject({
      canQueue: true,
      source: "current_verified_candidate_analysis",
      resumeMode: "email_verification_resume",
      schema: { registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" }
    });
    expect(JSON.stringify(result.schema)).not.toContain("solveSortableBoardSortableCaptcha");

    const markerAnalysis = {
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
        stage: "playwright_steps:4:waitForSelector",
        automatedRetryCount: 2,
        reason: "waiting for locator('form#resend[method=\\'post\\'] input[name=\\'creation_time\\'][type=\\'hidden\\']') to be visible; locator resolved to hidden"
      }
    };
    const markerSchema = buildRegistrationProbeSchemaFromAnalysis(markerAnalysis);
    expect(recoverRecipe({
      candidate: candidate("candidate-1", "site-1", markerAnalysis),
      currentSchema: markerSchema,
      previousJobs: []
    })).toMatchObject({
      canQueue: true,
      schema: { registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" }
    });

    const repairedMarkerAnalysis = {
      ...analysis,
      registrationProbe: {
        ...analysis.registrationProbe,
        registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
        stage: "playwright_steps:4:assertAttributeContains",
        automatedRetryCount: 3,
        reason: "waiting for locator('form#resend[method=\\'post\\'] input[name=\\'creation_time\\'][type=\\'hidden\\']') to be visible; locator resolved to hidden"
      }
    };
    const repairedMarkerSchema = buildRegistrationProbeSchemaFromAnalysis(repairedMarkerAnalysis);
    expect(recoverRecipe({
      candidate: candidate("candidate-1", "site-1", repairedMarkerAnalysis),
      currentSchema: repairedMarkerSchema,
      previousJobs: []
    })).toMatchObject({
      canQueue: true,
      schema: { registrationAdapter: "phpbb3_sortable_board_activation_resend_v3" }
    });
    const exhaustedMarkerAnalysis = {
      ...repairedMarkerAnalysis,
      registrationProbe: {
        ...repairedMarkerAnalysis.registrationProbe,
        automatedRetryCount: 4
      }
    };
    const exhausted = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", exhaustedMarkerAnalysis),
      currentSchema: repairedMarkerSchema,
      previousJobs: []
    });
    expect(exhausted.canQueue).toBe(false);
    expect(exhausted.blockerDetails).toContain("one-shot");

    const stopped = recoverRecipe({
      candidate: candidate("candidate-1", "site-1", {
        ...analysis,
        registrationProbe: {
          ...analysis.registrationProbe,
          registrationAdapter: "phpbb3_sortable_board_activation_resend_v3"
        }
      }),
      currentSchema: null,
      previousJobs: []
    });
    expect(stopped.canQueue).toBe(false);
    expect(stopped.blockerDetails).toContain("one-shot");
  });
});

function candidate(id: string, siteId: string, analysis: unknown) {
  return { id, siteId, analysis, scenario: { schema: null } };
}

function failedGenericProbe() {
  return {
    registrationMap: {
      registrationUrl: "https://site.example/register",
      fields: {
        email: { selector: "#email", source: "detected" },
        password: { selector: "#password", source: "detected" }
      }
    },
    registrationProbe: {
      status: "failed",
      registrationAdapter: "generic_fresh_login_resume_v1",
      errorType: "auth",
      stage: "playwright_steps:2:verifyFreshAuthenticatedSession",
      reason: "No usable login form for authenticated mapping"
    }
  };
}

function previousJob(input: {
  id: string;
  siteId: string;
  candidateId: string;
  schema: unknown;
}) {
  return {
    id: input.id,
    siteId: input.siteId,
    status: "manual_review",
    selectionReason: `scenario_smoke:scenario-${input.id};registration_probe:${input.candidateId}`,
    createdAt: new Date("2026-07-21T03:00:00.000Z"),
    finishedAt: new Date("2026-07-21T03:05:00.000Z"),
    scenario: {
      id: `scenario-${input.id}`,
      schema: input.schema
    }
  };
}

function recoverRecipe(input: Parameters<typeof recoverGenericRegistrationRecipeForRetry>[0]) {
  return recoverGenericRegistrationRecipeForRetry({ now: TEST_NOW, ...input });
}

function genericResumeSchema(startUrl: string, verifyExtras: Record<string, unknown> = {}) {
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "generic_fresh_login_resume_v1",
    steps: [
      { action: "goto", url: startUrl },
      { action: "verifyFreshAuthenticatedSession", startUrl, timeoutMs: 120_000, ...verifyExtras },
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

function fullRegistrationSchema(registrationUrl: string) {
  return {
    kind: "playwright_steps",
    probeOnly: true,
    steps: [
      { action: "goto", url: registrationUrl },
      { action: "fill", selector: "#email", value: "{{email}}" },
      { action: "fill", selector: "#password", value: "{{sitePassword}}" },
      { action: "click", selector: "#submit-registration" },
      { action: "registrationCheckpoint", registrationUrl, timeoutMs: 45_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: registrationUrl, timeoutMs: 120_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-authenticated" }
    ],
    success: { profileUrl: "{{profileUrl}}" }
  };
}
