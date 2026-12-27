import { describe, expect, it } from "vitest";
import { prepareSprint500ScenarioBackfillCandidate } from "./linkbuilding-sprint500-scenario-backfill";
import { validateScenarioSchema } from "./site-scenario-schema";

describe("linkbuilding sprint 500 scenario backfill", () => {
  it("prepares a safe email-registration draft with a registration checkpoint", () => {
    const result = prepareSprint500ScenarioBackfillCandidate(candidate("forum.example"));

    expect("schema" in result).toBe(true);
    if (!("schema" in result)) throw new Error("expected preparation");
    const actions = (result.schema.steps as Array<{ action: string }>).map((step) => step.action);
    expect(actions).toContain("registrationCheckpoint");
    expect(actions.indexOf("registrationCheckpoint")).toBeLessThan(actions.indexOf("followPlacementInstructions"));
    expect(validateScenarioSchema(result.schema)).toEqual([]);
    expect(result.analysis.sprint500).toMatchObject({
      source: "management_workbook_authorized_sprint_500",
      genericWorkbookDraft: true
    });
    expect((result.analysis.admission as { stage?: string }).stage).toBe("read_only_preflight");
  });

  it("keeps placed or active sites out of scenario backfill", () => {
    expect(prepareSprint500ScenarioBackfillCandidate(candidate("active.example", {
      site: { status: "active" }
    }))).toMatchObject({ reason: "already_placed_or_active" });
    expect(prepareSprint500ScenarioBackfillCandidate(candidate("placed.example", {
      site: { placements: [{ id: "placement-1" }] }
    }))).toMatchObject({ reason: "already_placed_or_active" });
  });

  it("requires permission evidence and enabled automation before apply-ready preparation", () => {
    expect(prepareSprint500ScenarioBackfillCandidate(candidate("permission.example", {
      site: { permissionEvidence: [] }
    }))).toMatchObject({ reason: "permission_evidence_missing" });
    expect(prepareSprint500ScenarioBackfillCandidate(candidate("automation.example", {
      site: { automationAllowed: false }
    }))).toMatchObject({ reason: "automation_not_enabled" });
  });

  it("rejects cross-site entry URLs from imported analysis", () => {
    const result = prepareSprint500ScenarioBackfillCandidate(candidate("safe.example", {
      analysis: {
        workbookInstructionEvidence: {
          exactRouteReady: true,
          placementType: "profile",
          registrationUrls: ["https://evil.example/register"],
          publicUrlExamples: []
        },
        registrationMap: {
          registrationUrl: "https://evil.example/register"
        }
      }
    }));

    expect(result).toMatchObject({ reason: "entry_url_cross_site" });
  });

  it("updates an existing unsmoked sprint draft when explicitly requested", () => {
    const result = prepareSprint500ScenarioBackfillCandidate(candidate("draft.example", {
      scenarioId: "old-candidate-scenario",
      site: {
        scenarios: [{
          id: "scenario-1",
          version: 2,
          status: "candidate",
          schema: { sprint500WorkbookDraft: true },
          notes: "Sprint 500 workbook Playwright draft.",
          lastSmokeStatus: null
        }]
      }
    }), { updateExistingDrafts: true });

    expect(result).toMatchObject({
      action: "update",
      scenarioId: "scenario-1",
      scenarioVersion: 2
    });
  });
});

function candidate(domain: string, overrides: {
  site?: Partial<NonNullable<Parameters<typeof prepareSprint500ScenarioBackfillCandidate>[0]["site"]>>;
  analysis?: Record<string, unknown>;
  scenarioId?: string | null;
} = {}): Parameters<typeof prepareSprint500ScenarioBackfillCandidate>[0] {
  return {
    id: `${domain}-candidate`,
    domain,
    url: `https://${domain}/`,
    status: "testing",
    testStatus: "not_started",
    reason: null,
    scenarioId: overrides.scenarioId ?? null,
    analysis: {
      workbookMetadata: {
        linkTypes: ["forum"],
        publicExamples: [`https://${domain}/users/demo`]
      },
      workbookInstructionEvidence: {
        exactRouteReady: false,
        placementType: "profile",
        registrationUrls: [`https://${domain}/register`],
        publicUrlExamples: [`https://${domain}/users/demo`]
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: `https://${domain}/register`,
        entryUrl: `https://${domain}/register`,
        fields: {},
        blockers: []
      },
      capabilities: {},
      ...overrides.analysis
    },
    draftSchema: null,
    batch: { source: "normalized_sites_20260722_v1" },
    site: {
      id: `${domain}-site`,
      domain,
      url: `https://${domain}/`,
      status: "candidate",
      automationAllowed: true,
      requiresCaptcha: false,
      requiresEmail: true,
      requiresProxy: false,
      permissionSource: "public-registration-reviewed: management_workbook_authorized_sprint_500",
      permissionEvidence: [{ id: "evidence-1" }],
      placements: [],
      scenarios: [],
      ...overrides.site
    }
  };
}
