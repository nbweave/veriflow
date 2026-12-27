import { describe, expect, it } from "vitest";
import { summarizeWorkbookQualification, type WorkbookQualificationCandidate } from "./workbook-qualification-report";

describe("workbook qualification report", () => {
  it("separates smoke-ready, registration-probe-ready, and unchecked candidates", () => {
    const now = new Date("2026-07-14T10:00:00.000Z");
    const summary = summarizeWorkbookQualification([
      candidate("direct", {
        learningPreflight: freshProbe(now, "viable"),
        registrationMap: {
          mode: "direct_submission",
          fields: {
            description: { selector: "textarea[name='description']", source: "detected" },
            link: { selector: "input[name='url']", source: "detected" }
          },
          blockers: []
        },
        capabilities: {}
      }),
      candidate("register", {
        learningPreflight: freshProbe(now, "individual_scenario_required"),
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://register.example/register",
          fields: {
            email: { selector: "input#email", source: "detected" },
            password: { selector: "input#password", source: "detected" }
          },
          submit: { selector: "#submit", evidence: ["form id=signup"] },
          blockers: []
        },
        capabilities: {}
      }),
      {
        ...candidate("captcha-register", {
          learningPreflight: {
            ...freshProbe(now, "terminal_blocked"),
            score: 0,
            reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
            signals: ["captcha"]
          },
          registrationMap: {
            mode: "registration",
            registrationUrl: "https://captcha-register.example/register",
            fields: {
              email: { selector: "#email", source: "detected" },
              password: { selector: "#password", source: "detected" }
            },
            submit: { evidence: ["form id=register"] },
            blockers: [{ type: "captcha", severity: "blocking" }]
          },
          capabilities: { captchaDetected: true }
        }),
        site: { status: "candidate", requiresCaptcha: true }
      },
      candidate("unchecked", {})
    ], now);

    expect(summary.total).toBe(4);
    expect(summary.freshChecked).toBe(3);
    expect(summary.registrationProbeReady).toEqual([{ id: "register", domain: "register.example" }]);
    expect(summary.registrationProbeCaptchaReady).toEqual([{ id: "captcha-register", domain: "captcha-register.example" }]);
    expect(summary.smokeReady).toEqual([{ id: "direct", domain: "direct.example" }]);
    expect(summary.notChecked).toEqual([{ id: "unchecked", domain: "unchecked.example" }]);
  });

  it("groups reusable platform fingerprints independently of generic domains", () => {
    const now = new Date("2026-07-14T10:00:00.000Z");
    const first = candidate("first", {
      learningPreflight: freshProbe(now, "individual_scenario_required"),
      pageTitle: "WordPress BuddyPress",
      registrationMap: { mode: "registration", fields: {}, blockers: [] },
      capabilities: {}
    });
    const second = {
      ...candidate("second", first.analysis as Record<string, unknown>),
      scenario: { schema: { workbookExampleUrls: ["https://second.example/members/demo"] } }
    };
    first.scenario = { schema: { workbookExampleUrls: ["https://first.example/members/demo"] } };

    const summary = summarizeWorkbookQualification([first, second], now);

    expect(summary.reusableFamilies).toEqual([
      expect.objectContaining({ fingerprint: "buddypress:profile:unknown_flow", count: 2 })
    ]);
  });

  it("does not report an already attempted registration probe as ready again", () => {
    const now = new Date("2026-07-14T10:00:00.000Z");
    const alreadyProbed = candidate("already-probed", {
      learningPreflight: freshProbe(now, "individual_scenario_required"),
      registrationProbe: { status: "failed", reason: "Registration form remained after submit" },
      registrationMap: {
        registrationUrl: "https://already-probed.example/register",
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" }
        },
        submit: { selector: "button[type=submit]" },
        blockers: []
      }
    });

    expect(summarizeWorkbookQualification([alreadyProbed], now).registrationProbeReady).toEqual([]);
  });
});

function candidate(id: string, analysis: Record<string, unknown>): WorkbookQualificationCandidate {
  return {
    id,
    domain: `${id}.example`,
    url: `https://${id}.example/`,
    analysis,
    draftSchema: null,
    site: { status: "candidate", requiresCaptcha: false },
    scenario: { schema: { kind: "playwright_steps", steps: [] } }
  };
}

function freshProbe(now: Date, status: string) {
  return {
    version: 1,
    status,
    score: 80,
    checkedAt: now.toISOString(),
    reason: "test",
    signals: []
  };
}
