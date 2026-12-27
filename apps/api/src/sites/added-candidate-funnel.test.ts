import { describe, expect, it } from "vitest";
import { summarizeAddedCandidateFunnel } from "./added-candidate-funnel";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";

const now = new Date("2026-07-17T12:00:00.000Z");

describe("added candidate funnel", () => {
  it("keeps exact IDs in mutually exclusive queues and produces the engine × preflight × readiness matrix", () => {
    const report = summarizeAddedCandidateFunnel([
      candidate("plain", readyAnalysis(), { engine: "phpBB", fingerprint: "phpbb:profile" }),
      candidate("captcha", captchaAnalysis(), {
        engine: "phpBB",
        fingerprint: "phpbb:profile",
        scenario: captchaScenario("captcha")
      }),
      candidate("adapter", { registrationMap: { mode: "registration", fields: {}, blockers: [] } }),
      candidate("terminal", readyAnalysis({ status: "terminal_blocked", reason: "No current registration or direct-submission form" })),
      candidate("missing", readyAnalysis(), { site: null })
    ], now);

    expect(report.counts).toEqual({
      addedCandidates: 5,
      freshPreflightCandidates: 4,
      reusableFamilies: 1
    });
    expect(report.queues.ready_without_captcha.map((entry) => entry.id)).toEqual(["plain"]);
    expect(report.queues.captcha_capable.map((entry) => entry.id)).toEqual(["captcha"]);
    expect(report.queues.adapter_incomplete.map((entry) => entry.id)).toEqual(["adapter"]);
    expect(report.queues.terminal_or_no_fit.map((entry) => entry.id)).toEqual(["terminal"]);
    expect(report.queues.missing_site_or_scenario.map((entry) => entry.id)).toEqual(["missing"]);
    expect(report.matrix).toContainEqual({
      engine: "phpbb",
      freshPreflight: "viable",
      registrationReadiness: "ready_without_captcha",
      count: 1
    });
    expect(report.topReusableFamilies).toEqual([{
      family: "phpbb:profile",
      engine: "phpbb",
      count: 2,
      domains: ["captcha.example", "plain.example"],
      candidateIds: ["captcha", "plain"]
    }]);
  });

  it("does not treat stale terminal evidence as a deletion decision and sends a ready adapter back through preflight", () => {
    const report = summarizeAddedCandidateFunnel([
      candidate("stale", readyAnalysis({
        status: "terminal_blocked",
        checkedAt: "2026-06-01T00:00:00.000Z",
        reason: "HTTP 404"
      }))
    ], now);

    expect(report.queues.ready_without_captcha).toMatchObject([{
      id: "stale",
      freshPreflight: "not_fresh",
      recordedPreflight: "terminal_blocked",
      queueStage: "read_only_preflight"
    }]);
  });

  it("only marks CAPTCHA capability when the compiled registration schema has a typed solver", () => {
    const analysis = captchaAnalysis();
    const report = summarizeAddedCandidateFunnel([
      candidate("missing-solver", analysis, {
        scenario: {
          status: "candidate",
          schema: {
            kind: "playwright_steps",
            steps: [{ action: "goto", url: "https://missing-solver.example/register" }, { action: "registrationCheckpoint" }]
          }
        }
      })
    ], now);

    expect(report.queues.adapter_incomplete).toMatchObject([{
      id: "missing-solver",
      registrationReadiness: "adapter_incomplete",
      reasons: ["registration_stage:captcha_solver_missing"]
    }]);
  });

  it("matches runtime eligibility for only the exact provider-free SortableBoard lane", () => {
    const exactSchema = exactJavaCardSchema();
    const report = summarizeAddedCandidateFunnel([
      candidate("javacard-exact", localDeferredAnalysis("No current registration or direct-submission form"), {
        scenario: { status: "candidate", schema: exactSchema }
      }),
      candidate("javacard-impostor", localDeferredAnalysis("No current registration or direct-submission form"), {
        scenario: {
          status: "candidate",
          schema: {
            ...exactSchema,
            steps: (exactSchema.steps as Array<Record<string, unknown>>).map((step) => step.action === "goto"
              ? { ...step, url: "https://attacker.example/boardforum/ucp.php?mode=register" }
              : step)
          }
        }
      })
    ], now);

    expect(report.queues.ready_without_captcha).toMatchObject([{
      id: "javacard-exact",
      freshPreflight: "terminal_blocked",
      queueStage: "registration_probe",
      reasons: ["fresh_preflight:terminal_local_contract"]
    }]);
    expect(report.queues.terminal_or_no_fit).toMatchObject([{
      id: "javacard-impostor",
      queueStage: "do_not_queue"
    }]);
  });
});

function candidate(
  id: string,
  analysis: Record<string, unknown>,
  options: {
    engine?: string;
    fingerprint?: string;
    site?: { status: string; requiresCaptcha: boolean } | null;
    scenario?: { status: string; schema: unknown } | null;
  } = {}
) {
  const scenario = options.scenario === undefined
    ? {
        status: "candidate",
        schema: {
          kind: "playwright_steps",
          steps: [
            { action: "goto", url: `https://${id}.example/register` },
            { action: "registrationCheckpoint" }
          ]
        }
      }
    : options.scenario;
  return {
    id,
    domain: `${id}.example`,
    url: `https://${id}.example/`,
    analysis: options.fingerprint
      ? { ...analysis, admission: { fingerprint: options.fingerprint } }
      : analysis,
    draftSchema: scenario?.schema ?? null,
    discoveryCandidates: options.engine ? [{ engine: options.engine }] : [],
    site: options.site === undefined ? { status: "candidate", requiresCaptcha: false } : options.site,
    scenario
  };
}

function readyAnalysis(preflight: { status?: string; checkedAt?: string; reason?: string } = {}) {
  return {
    learningPreflight: {
      version: 1,
      status: preflight.status ?? "viable",
      checkedAt: preflight.checkedAt ?? now.toISOString(),
      score: 80,
      reason: preflight.reason ?? "Actionable public placement path detected",
      signals: []
    },
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://example.test/register",
      fields: {
        email: { selector: "input[name=email]", source: "detected" },
        password: { selector: "input[name=password]", source: "detected" }
      },
      blockers: []
    },
    capabilities: { registrationFormDetected: true }
  };
}

function captchaAnalysis() {
  return {
    ...readyAnalysis({
      status: "terminal_blocked",
      reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy"
    }),
    registrationMap: {
      ...readyAnalysis().registrationMap,
      blockers: [{ type: "captcha" }]
    },
    capabilities: { registrationFormDetected: true, captchaDetected: true }
  };
}

function localDeferredAnalysis(reason = "CAPTCHA deferred by deterministic non-CAPTCHA policy") {
  return {
    learningPreflight: {
      version: 1,
      status: "terminal_blocked",
      checkedAt: now.toISOString(),
      score: 0,
      reason,
      signals: ["captcha"]
    },
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://board-fixture-a.example/boardforum/",
      fields: {},
      blockers: [{ type: "missing_registration_form" }]
    },
    capabilities: { registrationFormDetected: false }
  };
}

function exactJavaCardSchema() {
  return buildRegistrationProbeSchemaFromAnalysis({
    workbookInstructionEvidence: {
      registrationUrls: ["https://board-fixture-a.example/boardforum/ucp.php?mode=register"]
    },
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://board-fixture-a.example/boardforum/",
      fields: {},
      blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
    }
  })!;
}

function captchaScenario(id: string) {
  return {
    status: "candidate",
    schema: {
      kind: "playwright_steps",
      steps: [
        { action: "goto", url: `https://${id}.example/register` },
        { action: "solveCaptcha", kind: "recaptcha" },
        { action: "registrationCheckpoint" }
      ]
    }
  };
}
