import { describe, expect, it } from "vitest";
import { buildLinkbuildingRepairBacklog, type LinkbuildingRepairIntakeCandidate, type LinkbuildingRepairScanRow, type LinkbuildingRepairSite } from "./linkbuilding-repair-backlog";
import type { LinkbuildingCandidate } from "./linkbuilding-workbook";

describe("linkbuilding repair backlog", () => {
  it("keeps already runnable real external sites out of the repair backlog", () => {
    const report = buildLinkbuildingRepairBacklog({
      now: new Date("2026-07-08T00:00:00.000Z"),
      workbookCandidates: [candidate("ready.example")],
      sites: [
        site("ready.example", {
          status: "active",
          automationAllowed: true,
          scenarios: [{ status: "active", lastSmokeStatus: "succeeded" }]
        })
      ],
      intakeCandidates: []
    });

    expect(report.summary.realExternalRunnableSites).toBe(1);
    expect(report.summary.byLane.already_runnable).toBe(1);
    expect(report.topBacklog).toHaveLength(0);
  });

  it("prioritizes queue-ready candidates when a scenario and smoke-ready map exist", () => {
    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [candidate("queue.example")],
      sites: [
        site("queue.example", {
          automationAllowed: true,
          scenarios: [{ id: "scenario-1", status: "candidate", lastSmokeStatus: null }]
        })
      ],
      intakeCandidates: [intake("queue.example", highConfidenceAnalysis())]
    });

    expect(report.summary.queueReady).toBe(1);
    expect(report.domains.queueReady).toEqual(["queue.example"]);
    expect(report.topBacklog[0]).toMatchObject({
      domain: "queue.example",
      lane: "queue_ready",
      route: "test_ready"
    });
  });

  it("separates signup-link candidates into the browser-check lane", () => {
    const scanRow: LinkbuildingRepairScanRow = {
      domain: "signup.example",
      route: "needs_browser_check",
      routeReasons: ["registration_link_but_no_form"],
      blockers: ["missing_registration_form", "missing_email", "missing_password"],
      entryLinks: ["https://signup.example/register"],
      class: "review",
      smokeReady: false
    };

    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [candidate("signup.example")],
      sites: [site("signup.example")],
      intakeCandidates: [],
      scanRows: [scanRow]
    });

    expect(report.summary.browserCheck).toBe(1);
    expect(report.domains.browserCheck).toEqual(["signup.example"]);
    expect(report.topBacklog[0].recommendedAction).toContain("signup URL");
  });

  it("does not call exhausted manual-review candidates queue-ready", () => {
    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [candidate("exhausted.example")],
      sites: [
        site("exhausted.example", {
          automationAllowed: true,
          scenarios: [{ id: "scenario-1", status: "candidate", lastSmokeStatus: "failed" }]
        })
      ],
      intakeCandidates: [
        {
          ...intake("exhausted.example", highConfidenceAnalysis()),
          status: "manual_review",
          testStatus: "manual_review",
          requestedTests: 1,
          manualReviewTests: 1
        }
      ]
    });

    expect(report.summary.queueReady).toBe(0);
    expect(report.rows[0]).toMatchObject({
      lane: "scenario_repair"
    });
  });

  it("keeps workbook captcha-required candidates out of unscanned waves", () => {
    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [{ ...candidate("captcha-hint.example"), requiresCaptcha: true }],
      sites: [site("captcha-hint.example")],
      intakeCandidates: []
    });

    expect(report.summary.unscanned).toBe(0);
    expect(report.rows[0]).toMatchObject({
      lane: "captcha_review"
    });
  });

  it("keeps runtime captcha-required sites out of unscanned waves", () => {
    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [candidate("runtime-captcha.example")],
      sites: [site("runtime-captcha.example", { requiresCaptcha: true })],
      intakeCandidates: []
    });

    expect(report.summary.unscanned).toBe(0);
    expect(report.rows[0]).toMatchObject({
      lane: "captcha_review"
    });
  });

  it("prefers confirmed active scenarios over newer failed candidate scenarios", () => {
    const report = buildLinkbuildingRepairBacklog({
      now: new Date("2026-07-08T00:00:00.000Z"),
      workbookCandidates: [candidate("older-active.example")],
      sites: [
        site("older-active.example", {
          status: "active",
          automationAllowed: true,
          scenarios: [
            { id: "scenario-3", status: "candidate", lastSmokeStatus: "failed" },
            { id: "scenario-1", status: "active", lastSmokeStatus: "succeeded" }
          ]
        })
      ],
      intakeCandidates: []
    });

    expect(report.summary.byLane.already_runnable).toBe(1);
    expect(report.rows[0].site).toMatchObject({
      scenarioStatus: "active",
      lastSmokeStatus: "succeeded"
    });
  });

  it("separates legacy broken sites from normal scenario repair", () => {
    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [candidate("legacy-broken.example")],
      sites: [site("legacy-broken.example", { status: "broken" })],
      intakeCandidates: []
    });

    expect(report.summary.legacyRepair).toBe(1);
    expect(report.domains.legacyRepair).toEqual(["legacy-broken.example"]);
    expect(report.rows[0]).toMatchObject({
      lane: "legacy_repair"
    });
  });

  it("keeps strict scan blockers stronger than legacy repair", () => {
    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [candidate("broken-captcha.example")],
      sites: [site("broken-captcha.example", { status: "broken" })],
      intakeCandidates: [],
      scanRows: [
        {
          domain: "broken-captcha.example",
          route: "captcha_review",
          blockers: ["captcha"],
          strictSignals: ["captcha"],
          entryLinks: []
        }
      ]
    });

    expect(report.summary.legacyRepair).toBe(0);
    expect(report.rows[0]).toMatchObject({
      lane: "captcha_review"
    });
  });

  it("routes noindex candidates to placement-only scenario repair instead of policy blocked", () => {
    const report = buildLinkbuildingRepairBacklog({
      workbookCandidates: [candidate("blocked.example")],
      sites: [site("blocked.example")],
      intakeCandidates: [
        intake("blocked.example", {
          ...highConfidenceAnalysis(),
          capabilities: {
            ...highConfidenceAnalysis().capabilities,
            indexingBlockedDetected: true
          }
        })
      ]
    });

    expect(report.summary.blocked).toBe(0);
    expect(report.rows[0]).toMatchObject({
      lane: "scenario_repair",
      route: "test_ready"
    });
  });
});

function candidate(domain: string): LinkbuildingCandidate {
  return {
    domain,
    url: `https://${domain}/`,
    sourceSheets: ["Sheet1"],
    linkTypes: ["профиль"],
    linkAttributes: ["Dofollow"],
    maxDr: 70,
    maxTraffic: 1000,
    exampleUrls: [`https://${domain}/profile/demo`],
    exampleClasses: ["profile"],
    exampleDomains: [domain],
    sourceDispositions: ["normal"],
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: true,
    requiresCaptcha: false,
    requiresProxy: false,
    automationAllowed: false,
    executorType: "playwright",
    status: "candidate",
    priority: 700,
    notes: "test candidate",
    rows: [{ sheet: "Sheet1", rowNumber: 2 }]
  };
}

function site(domain: string, overrides: Partial<LinkbuildingRepairSite> = {}): LinkbuildingRepairSite {
  return {
    domain,
    status: "manual_review",
    automationAllowed: false,
    supportsAnchor: true,
    executorType: "playwright",
    priority: 700,
    scenarios: [],
    ...overrides
  };
}

function intake(domain: string, analysis: unknown): LinkbuildingRepairIntakeCandidate {
  return {
    id: `${domain}-candidate`,
    domain,
    status: "added",
    testStatus: "not_started",
    analysis,
    requestedTests: 1,
    queuedTests: 0,
    passedTests: 0,
    failedTests: 0,
    manualReviewTests: 0,
    createdAt: "2026-07-08T00:00:00.000Z",
    batch: { source: "test", targetUrl: "https://target.example/", requestedTests: 1 },
    scenario: { id: "scenario-1", status: "candidate", lastSmokeStatus: null }
  };
}

function highConfidenceAnalysis() {
  return {
    confidence: "high",
    capabilities: {
      captchaDetected: false,
      botChallengeDetected: false,
      indexingBlockedDetected: false,
      publicPostingUnavailableDetected: false,
      authWallDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      mode: "registration",
      blockers: [],
      discoveredEntryLinks: [],
      fields: {
        email: { source: "detected", selector: "input[name=email]" },
        password: { source: "detected", selector: "input[name=password]" },
        description: { source: "detected", selector: "textarea[name=description]" },
        link: { source: "detected", selector: "input[name=url]" }
      }
    }
  };
}
