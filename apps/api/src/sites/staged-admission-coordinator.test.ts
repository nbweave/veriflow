import { describe, expect, it } from "vitest";
import {
  allocateStagedAdmissionBudget,
  planStagedAdmissionCandidate,
  selectStagedAdmissionWindow,
  type StagedAdmissionAction,
  type StagedAdmissionPlanningCandidate
} from "./staged-admission-coordinator";

describe("staged admission coordinator planning", () => {
  it("refreshes deterministic metadata before any network or external action", () => {
    expect(planStagedAdmissionCandidate(candidate(baseRegistrationAnalysis()), { allowPlacementWrites: false })).toMatchObject({
      action: "refresh_metadata",
      exactCanaryReady: false
    });
  });

  it("plans bounded read-only preflight after metadata is current", () => {
    const value = settled(candidate(baseRegistrationAnalysis()));
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "read_only_preflight"
    });
  });

  it("admits a scenario-less workbook candidate to GET-only preflight", () => {
    const value = settled(candidate(baseRegistrationAnalysis(), { scenario: null }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "read_only_preflight",
      canMutateExternalSite: false
    });
  });

  it("does not queue a registration whose fresh preflight is terminally blocked", () => {
    const value = settled(candidate({
      ...baseRegistrationAnalysis(),
      learningPreflight: {
        version: 1,
        status: "terminal_blocked",
        score: 10,
        checkedAt: new Date().toISOString(),
        reason: "Unsupported required field detected",
        signals: []
      }
    }));
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("Unsupported required field")
    });
  });

  it("blocks fresh generic exact registration until a family-specific adapter exists", () => {
    const analysis = {
      ...baseRegistrationAnalysis(),
      learningPreflight: freshPreflight("individual_scenario_required")
    };
    const value = settled(candidate(analysis));
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("Generic exact registration requires a family-specific adapter")
    });
  });

  it("runs and enforces anonymous public-profile preflight before exact phpBB3 registration", () => {
    const missingProof = settled(candidate(exactPhpBb3CoordinatorAnalysis()));
    expect(planStagedAdmissionCandidate(missingProof, { allowPlacementWrites: false })).toMatchObject({
      action: "read_only_preflight",
      reason: expect.stringContaining("anonymous phpbb3 public-profile preflight")
    });

    const loginWall = settled(candidate({
      ...exactPhpBb3CoordinatorAnalysis(),
      anonymousForumPublicProfilePreflight: {
        version: 1,
        family: "phpbb3",
        status: "login_wall",
        checkedAt: new Date().toISOString(),
        reason: "Forum explicitly requires login to view member profiles"
      }
    }));
    expect(planStagedAdmissionCandidate(loginWall, { allowPlacementWrites: false })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("blocks registration")
    });

    const anonymousPublic = settled(candidate({
      ...exactPhpBb3CoordinatorAnalysis(),
      anonymousForumPublicProfilePreflight: {
        version: 1,
        family: "phpbb3",
        status: "public",
        checkedAt: new Date().toISOString(),
        reason: "Exact member profile is readable in an anonymous GET-only session"
      }
    }));
    expect(planStagedAdmissionCandidate(anonymousPublic, { allowPlacementWrites: false })).toMatchObject({
      action: "registration_probe",
      canMutateExternalSite: true
    });
  });

  it("blocks account creation without explicit external-site permission", () => {
    const value = settled(candidate({
      ...baseRegistrationAnalysis(),
      learningPreflight: freshPreflight("individual_scenario_required")
    }, { site: { url: "https://site.example/", status: "candidate", permissionSource: "workbook import" } }));
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("permissionSource")
    });
  });

  it("does not duplicate an existing staged job", () => {
    const value = settled(candidate({
      ...baseRegistrationAnalysis(),
      learningPreflight: freshPreflight("individual_scenario_required")
    }, { activeJobKinds: new Set(["registration"]) }));
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "in_flight",
      reason: "Existing staged job: registration"
    });
  });

  it("keeps an exact authenticated canary read-only until explicit write opt-in", () => {
    const value = settled(candidate(exactAuthenticatedAnalysis()));
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "placement_canary_ready",
      exactCanaryReady: true
    });
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: true })).toMatchObject({
      action: "placement_canary",
      exactCanaryReady: true,
      canMutateExternalSite: true
    });
  });

  it("reports exact CAPTCHA registration readiness while paid CAPTCHA is disabled", () => {
    const value = settled(candidate(captchaRegistrationAnalysis(), {
      site: {
        url: "https://site.example/",
        status: "candidate",
        requiresCaptcha: true,
        permissionSource: "site-owner-approved: coordinator test"
      }
    }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false, allowCaptcha: false })).toMatchObject({
      action: "captcha_registration_ready",
      captchaRegistrationReady: true,
      canMutateExternalSite: true
    });
  });

  it("plans paid CAPTCHA registration only after explicit opt-in", () => {
    const value = settled(candidate(captchaRegistrationAnalysis(), {
      site: {
        url: "https://site.example/",
        status: "candidate",
        requiresCaptcha: true,
        permissionSource: "site-owner-approved: coordinator test"
      }
    }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false, allowCaptcha: true })).toMatchObject({
      action: "captcha_registration_probe",
      captchaRegistrationReady: true
    });
  });

  it("does not retry one-shot phpBB2 registration after a CAPTCHA failure", () => {
    const failed = {
      ...captchaRegistrationAnalysis(),
      registrationProbe: {
        status: "failed",
        errorType: "captcha",
        reason: "CAPTCHA blocks registration completion",
        automatedRetryCount: 0
      }
    };
    const value = settled(candidate(failed, {
      site: {
        url: "https://site.example/",
        status: "candidate",
        requiresCaptcha: true,
        permissionSource: "public-registration-reviewed: https://site.example/register"
      }
    }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false, allowCaptcha: true })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("requires an explicit retry workflow")
    });
  });

  it("does not repeatedly schedule a failed registration when no recovery schema can compile", () => {
    const value = settled(candidate({
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://site.example/register",
        fields: {},
        blockers: [{ type: "missing_email" }, { type: "missing_password" }]
      },
      learningPreflight: freshPreflight("individual_scenario_required"),
      registrationProbe: {
        status: "failed",
        errorType: "captcha",
        reason: "CAPTCHA blocks registration completion",
        automatedRetryCount: 0
      }
    }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false, allowCaptcha: true })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("requires an explicit retry workflow")
    });
  });

  it("uses a compiled fresh-login recovery after an inconclusive registration submit", () => {
    const value = settled(candidate({
      ...baseRegistrationAnalysis(),
      learningPreflight: freshPreflight("individual_scenario_required"),
      registrationProbe: {
        status: "failed",
        registrationAdapter: "generic_exact_registration_v1",
        errorType: "validation",
        stage: "playwright_steps:8:registrationCheckpoint",
        reason: "Registration form is still present after submission",
        screenshotPath: "/artifacts/registration.png",
        automatedRetryCount: 0
      }
    }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "registration_probe",
      reason: expect.stringContaining("compiled login-only")
    });
  });

  it("re-maps one legacy authenticated landing page through bounded read-only profile discovery", () => {
    const value = settled(candidate({
      ...baseRegistrationAnalysis(),
      learningPreflight: freshPreflight("individual_scenario_required"),
      registrationProbe: {
        status: "registered",
        registrationAdapter: "generic_exact_registration_v1",
        profileUrl: "https://site.example/home",
        assignedUsername: "owner",
        evidence: { url: "https://site.example/home", fields: [], navigation: [] }
      },
      authenticatedMapping: {
        version: 1,
        status: "mapped",
        profileUrl: "https://site.example/home",
        evidence: { url: "https://site.example/home", fields: [], navigation: [] }
      }
    }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: false })).toMatchObject({
      action: "authenticated_mapping",
      reason: expect.stringContaining("read-only profile-editor discovery")
    });
  });

  it("repairs a false mapped result that ended on a login page instead of blocking it as completed", () => {
    const value = settled(candidate({
      ...baseRegistrationAnalysis(),
      learningPreflight: freshPreflight("individual_scenario_required"),
      registrationProbe: {
        status: "registered",
        registrationAdapter: "generic_exact_registration_v1",
        profileUrl: "https://site.example/home",
        assignedUsername: "owner",
        evidence: { url: "https://site.example/home", fields: [], navigation: [] }
      },
      authenticatedMapping: {
        version: 1,
        discoveryVersion: 2,
        status: "mapped",
        profileUrl: "https://site.example/login",
        evidence: {
          url: "https://site.example/login",
          title: "Sign in",
          fields: [{ selector: "#password", type: "password", name: "password" }],
          navigation: []
        }
      },
      authenticatedPlacementMap: {
        status: "navigation_only",
        profileUrl: "https://site.example/login",
        fields: {},
        navigation: []
      }
    }));

    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: true })).toMatchObject({
      action: "authenticated_mapping",
      exactCanaryReady: false,
      reason: expect.stringContaining("stored as authenticated mapping evidence")
    });
  });

  it("does not duplicate a canary during delayed verification or after a terminal failure", () => {
    const value = settled(candidate(exactAuthenticatedAnalysis(), {
      scenario: { schema: null, lastSmokeStatus: "awaiting_verification" }
    }));
    expect(planStagedAdmissionCandidate(value, { allowPlacementWrites: true })).toMatchObject({
      action: "in_flight",
      reason: expect.stringContaining("delayed public verification")
    });
    expect(planStagedAdmissionCandidate({
      ...value,
      scenario: { schema: null, lastSmokeStatus: "failed" },
      testStatus: "manual_review",
      manualReviewTests: 1
    }, { allowPlacementWrites: true })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("Previous authenticated placement canary failed")
    });
  });

  it("allows one exact canary on a different proven public surface after a private profile failure", () => {
    const value = settled(candidate(exactAuthenticatedAnalysis(), {
      scenario: {
        schema: { authenticatedPlacementCanaryMode: "read_blog_content" },
        lastSmokeJobId: "job-private-content",
        lastSmokeStatus: "failed",
        lastSmokeMessage: "Placed URL does not publicly render the target link"
      }
    }));

    expect(planStagedAdmissionCandidate({
      ...value,
      testStatus: "manual_review",
      manualReviewTests: 1
    }, { allowPlacementWrites: true })).toMatchObject({
      action: "placement_canary",
      exactCanaryReady: true
    });
  });

  it("does not reopen a different canary mode after an unrelated runtime failure", () => {
    const value = settled(candidate(exactAuthenticatedAnalysis(), {
      scenario: {
        schema: { authenticatedPlacementCanaryMode: "read_blog_content" },
        lastSmokeJobId: "job-runtime-failure",
        lastSmokeStatus: "failed",
        lastSmokeMessage: "runtime timeout"
      }
    }));

    expect(planStagedAdmissionCandidate({
      ...value,
      testStatus: "manual_review",
      manualReviewTests: 1
    }, { allowPlacementWrites: true })).toMatchObject({
      action: "blocked",
      reason: expect.stringContaining("Previous authenticated placement canary failed")
    });
  });
});

describe("staged admission coordinator budgets", () => {
  it("does not let earlier blocked rows starve later actionable candidates", () => {
    const blocked = Array.from({ length: 25 }, (_, index) => ({
      ...plan(`blocked-${index}`, "registration_probe"),
      action: "blocked" as const
    }));
    const actionable = plan("ready", "registration_probe");

    expect(selectStagedAdmissionWindow([...blocked, actionable], 25).map((item) => item.candidateId))
      .toContain("ready");
  });

  it("finishes placement and mapping before opening more registration work", () => {
    const plans = [
      plan("preflight", "read_only_preflight"),
      plan("registration", "registration_probe"),
      plan("mapping", "authenticated_mapping"),
      plan("placement", "placement_canary")
    ];

    expect(selectStagedAdmissionWindow(plans, 3).map((item) => item.candidateId))
      .toEqual(["placement", "mapping", "registration"]);
  });

  it("caps both stage actions and total queued jobs", () => {
    const plans = [
      plan("one", "registration_probe"),
      plan("two", "authenticated_mapping"),
      plan("three", "placement_canary")
    ];
    const allocation = allocateStagedAdmissionBudget(plans, {
      metadata: 0,
      preflight: 0,
      registrations: 2,
      captchaRegistrations: 0,
      mappings: 2,
      placementCanaries: 2,
      queuedJobs: 2
    });

    expect(allocation.selected.map((item) => item.candidateId)).toEqual(["one", "two"]);
    expect(allocation.deferred).toEqual([expect.objectContaining({ candidateId: "three", deferredReason: "queued job budget exhausted" })]);
  });

  it("defers an opted-in CAPTCHA registration when its paid budget is zero", () => {
    const value = settled(candidate(captchaRegistrationAnalysis(), {
      site: {
        url: "https://site.example/",
        status: "candidate",
        requiresCaptcha: true,
        permissionSource: "site-owner-approved: coordinator test"
      }
    }));
    const captchaPlan = planStagedAdmissionCandidate(value, { allowPlacementWrites: false, allowCaptcha: true });
    const allocation = allocateStagedAdmissionBudget([captchaPlan], {
      metadata: 0,
      preflight: 0,
      registrations: 10,
      captchaRegistrations: 0,
      mappings: 10,
      placementCanaries: 0,
      queuedJobs: 10
    });

    expect(allocation.selected).toEqual([]);
    expect(allocation.deferred).toEqual([expect.objectContaining({
      action: "captcha_registration_probe",
      deferredReason: "captchaRegistrations budget exhausted"
    })]);
  });
});

function candidate(analysis: unknown, overrides: Partial<StagedAdmissionPlanningCandidate> = {}): StagedAdmissionPlanningCandidate {
  return {
    id: "candidate-1",
    domain: "site.example",
    url: "https://site.example/",
    analysis,
    draftSchema: null,
    queuedTests: 0,
    site: {
      url: "https://site.example/",
      status: "candidate",
      permissionSource: "site-owner-approved: coordinator test"
    },
    scenario: { schema: null },
    activeJobKinds: new Set(),
    ...overrides
  };
}

function settled(value: StagedAdmissionPlanningCandidate) {
  const first = planStagedAdmissionCandidate(value, { allowPlacementWrites: false });
  return { ...value, analysis: first.refreshedAnalysis };
}

function baseRegistrationAnalysis() {
  return {
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://site.example/register",
      fields: {
        email: { selector: "#email", source: "detected" },
        password: { selector: "#password", source: "detected" },
        description: { selector: "textarea", source: "fallback" },
        link: { selector: "input[type=url]", source: "fallback" }
      },
      submit: { evidence: ["form id=register"] },
      blockers: [{ type: "missing_description" }, { type: "missing_link" }]
    },
    capabilities: { registrationFormDetected: true }
  };
}

function exactAuthenticatedAnalysis() {
  return {
    ...baseRegistrationAnalysis(),
    learningPreflight: freshPreflight("individual_scenario_required"),
    registrationProbe: {
      status: "registered",
      registrationAdapter: "generic_exact_registration_v1",
      profileUrl: "https://site.example/profile/owner",
      assignedUsername: "owner",
      evidence: { navigation: [{ text: "My profile", href: "https://site.example/profile/owner" }] }
    },
    authenticatedMapping: { status: "mapped" },
    authenticatedPlacementMap: {
      status: "selectors_observed",
      profileUrl: "https://site.example/settings/profile",
      fields: {
        description: { source: "authenticated_evidence", selector: "#bio" },
        link: { source: "authenticated_evidence", selector: "#website" }
      },
      controls: { submit: { source: "authenticated_evidence", selector: "button[type='submit']" } }
    }
  };
}

function captchaRegistrationAnalysis() {
  return {
    ...baseRegistrationAnalysis(),
    learningPreflight: {
      version: 1,
      status: "terminal_blocked",
      score: 0,
      checkedAt: new Date().toISOString(),
      reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
      signals: ["captcha"]
    },
    capabilities: { registrationFormDetected: true, captchaDetected: true },
    registrationMap: {
      mode: "registration",
      registrationUrl: "https://site.example/phpBB2/profile.php?mode=register&agreed=true&sid=stale",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='new_password']", source: "detected" },
        passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" },
        link: { selector: "input[name='website']", source: "detected" }
      },
      submit: {
        selector: "input[name='submit']",
        evidence: ["form action=profile.php?sid=dynamic"]
      },
      discoveredEntryLinks: [
        { url: "https://site.example/phpBB2/profile.php?mode=viewprofile&u=42", evidence: "workbook" }
      ],
      blockers: [{ type: "captcha" }]
    }
  };
}

function exactPhpBb3CoordinatorAnalysis() {
  return {
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    learningPreflight: freshPreflight("individual_scenario_required"),
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: "https://forum.example/community/ucp.php?mode=register&language=ru&sid=stale-session",
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='new_password']", source: "detected" },
        passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" }
      },
      submit: {
        selector: "input[name='submit']",
        evidence: [
          "form id=register",
          "form action=/community/ucp.php?language=ru&mode=register&sid=dynamic-session"
        ]
      },
      requiredCheckboxes: [],
      blockers: []
    }
  };
}

function freshPreflight(status: "viable" | "individual_scenario_required") {
  return {
    version: 1,
    status,
    score: 80,
    checkedAt: new Date().toISOString(),
    reason: "current",
    signals: ["registration_form"]
  };
}

function plan(candidateId: string, action: StagedAdmissionAction) {
  return {
    candidateId,
    domain: `${candidateId}.example`,
    action,
    reason: "ready",
    refreshedAnalysis: {},
    canMutateExternalSite: true,
    exactCanaryReady: action === "placement_canary",
    captchaRegistrationReady: false
  } as const;
}
