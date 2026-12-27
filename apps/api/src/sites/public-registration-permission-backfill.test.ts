import { describe, expect, it } from "vitest";
import { planPublicRegistrationPermissionBackfill } from "./public-registration-permission-backfill";

describe("public registration permission backfill", () => {
  it("creates Playwright permission entries without ownership or CMS data", () => {
    const result = planPublicRegistrationPermissionBackfill([candidate()]);

    expect(result.entries).toEqual([expect.objectContaining({
      domain: "community.example",
      evidenceType: "public-registration-reviewed",
      evidenceReference: "https://community.example/register"
    })]);
    expect(JSON.stringify(result.entries)).not.toMatch(/owner|credential|wordpress|cmsFamily/i);
  });

  it.each([
    ["cross-domain registration", { registrationUrl: "https://attacker.example/register" }],
    ["HTTP registration", { registrationUrl: "http://community.example/register" }],
    ["direct submission", { mode: "direct_submission" }]
  ])("rejects %s", (_name, registrationMap) => {
    const value = candidate({ registrationMap: { ...baseRegistrationMap(), ...registrationMap } });
    expect(planPublicRegistrationPermissionBackfill([value]).entries).toEqual([]);
  });

  it("does not duplicate a site or replace active structured evidence", () => {
    const first = candidate();
    const duplicate = { ...candidate(), id: "candidate-2" };
    const withEvidence = candidate({}, [{ id: "evidence-1" }]);
    expect(planPublicRegistrationPermissionBackfill([first, duplicate]).entries).toHaveLength(1);
    expect(planPublicRegistrationPermissionBackfill([withEvidence]).entries).toEqual([]);
  });

  it.each([
    ["missing fresh preflight", { learningPreflight: undefined }],
    ["terminal preflight", { learningPreflight: preflight("terminal_blocked") }],
    ["draft-only registration", { learningPreflight: preflight("viable"), registrationMap: { mode: "registration", registrationUrl: "https://community.example/register" } }]
  ])("does not grant permission for %s", (_name, analysisOverrides) => {
    expect(planPublicRegistrationPermissionBackfill([candidate(analysisOverrides)]).entries).toEqual([]);
  });

  it("grants reviewed permission to the exact SortableBoard local contract after a terminal terms preflight", () => {
    const result = planPublicRegistrationPermissionBackfill([javaCardCandidate()]);
    expect(result.entries).toEqual([expect.objectContaining({
      domain: "board-fixture-a.example",
      registrationUrl: "https://board-fixture-a.example/boardforum/ucp.php?mode=register",
      evidenceReference: "https://board-fixture-a.example/boardforum/ucp.php?mode=register"
    })]);
  });

  it("does not let an adapter-name or local-step impostor bypass terminal preflight", () => {
    const impostor = candidate({
      learningPreflight: {
        ...preflight("terminal_blocked"),
        reason: "No current registration or direct-submission form"
      },
      admission: { registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1" },
      registrationMap: {
        ...executableRegistrationMap(),
        solveAction: "solveSortableBoardSortableCaptcha"
      },
      anonymousForumPublicProfilePreflight: javaCardPublicProfileEvidence()
    });
    expect(planPublicRegistrationPermissionBackfill([impostor]).entries).toEqual([]);
  });
});

function javaCardCandidate() {
  const registrationUrl = "https://board-fixture-a.example/boardforum/ucp.php?mode=register";
  return {
    id: "candidate-sortable_board",
    domain: "board-fixture-a.example",
    url: "https://board-fixture-a.example/boardforum/",
    analysis: {
      workbookInstructionEvidence: {
        registrationUrls: [registrationUrl],
        publicUrlExamples: ["https://board-fixture-a.example/boardforum/memberlist.php?mode=viewprofile&u=15235"]
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://board-fixture-a.example/boardforum/",
        discoveredEntryLinks: [{ url: registrationUrl, evidence: "linkbuilding_workbook_instruction" }],
        fields: {},
        blockers: [{ type: "missing_registration_form", severity: "manual_review" }]
      },
      capabilities: {
        registrationFormDetected: false,
        captchaDetected: false,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      learningPreflight: {
        ...preflight("terminal_blocked"),
        reason: "No current registration or direct-submission form"
      },
      anonymousForumPublicProfilePreflight: javaCardPublicProfileEvidence()
    },
    site: {
      id: "site-sortable_board",
      domain: "board-fixture-a.example",
      permissionSource: null,
      requiresCaptcha: false,
      permissionEvidence: []
    }
  };
}

function javaCardPublicProfileEvidence() {
  const url = "https://board-fixture-a.example/boardforum/memberlist.php?mode=viewprofile&u=15235";
  return {
    version: 1,
    family: "phpbb3",
    status: "public",
    checkedAt: new Date().toISOString(),
    reason: "Exact member profile is readable in an anonymous GET-only session",
    requestedUrl: url,
    finalUrl: url,
    httpStatus: 200
  };
}

function candidate(
  analysisOverrides: Record<string, unknown> = {},
  permissionEvidence: Array<{ id: string }> = []
) {
  return {
    id: "candidate-1",
    domain: "community.example",
    url: "https://community.example/",
    analysis: {
      registrationMap: executableRegistrationMap(),
      capabilities: { registrationFormDetected: true, descriptionFieldDetected: true, linkFieldDetected: true },
      learningPreflight: preflight("viable"),
      ...analysisOverrides
    },
    site: {
      id: "site-1",
      domain: "community.example",
      permissionSource: null,
      permissionEvidence
    }
  };
}

function baseRegistrationMap() {
  return {
    mode: "registration",
    registrationUrl: "https://community.example/register"
  };
}

function executableRegistrationMap() {
  return {
    ...baseRegistrationMap(),
    version: 3,
    fields: {
      email: { selector: "input[name='email']", source: "detected" },
      password: { selector: "input[name='password']", source: "detected" },
      description: { selector: "textarea[name='description']", source: "detected" },
      link: { selector: "input[name='website']", source: "detected" }
    },
    submit: { selector: "#register-submit", source: "detected", evidence: ["form id=register"] },
    blockers: []
  };
}

function preflight(status: "viable" | "terminal_blocked") {
  return {
    version: 1,
    strategyVersion: 2,
    status,
    score: status === "viable" ? 90 : 0,
    checkedAt: new Date().toISOString(),
    httpStatus: 200,
    reason: status === "viable" ? "Actionable public placement path detected" : "No current form",
    signals: []
  };
}
