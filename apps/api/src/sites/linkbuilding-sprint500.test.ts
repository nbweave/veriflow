import { describe, expect, it } from "vitest";
import {
  buildSprint500PermissionEntries,
  classifySprint500Candidate,
  selectSprint500Wave,
  sprint500CoordinatorChunks,
  sprint500WorkbookDigest,
  type Sprint500Candidate
} from "./linkbuilding-sprint500";

const NOW = new Date("2026-07-23T00:00:00.000Z");
const FRESH_CHECKED_AT = "2026-07-22T23:55:00.000Z";

describe("linkbuilding sprint 500", () => {
  it("ranks exact route candidates ahead of generic workbook rows", () => {
    const exact = candidate("exact.example", {
      workbookInstructionEvidence: {
        exactRouteReady: true,
        placementType: "profile",
        routeContract: "workbook_platform_contract:phpbb"
      },
      workbookMetadata: { linkTypes: ["forum"], publicExamples: ["https://exact.example/member/1"] }
    });
    const generic = candidate("generic.example", {
      workbookInstructionEvidence: { exactRouteReady: false, placementType: "unknown" },
      workbookMetadata: { linkTypes: [], publicExamples: [] }
    });

    const selected = selectSprint500Wave([generic, exact], { limit: 2 });

    expect(selected.selected.map((item) => item.domain)).toEqual(["exact.example", "generic.example"]);
    expect(selected.families[0]?.key).toBe("workbook_platform_contract:phpbb");
  });

  it("fast-defers non-sprint paths and transient infrastructure blockers", () => {
    const phone = classifySprint500Candidate(candidate("phone.example", {}, { reason: "Registration requires phone SMS verification" }));
    const oauth = classifySprint500Candidate(candidate("oauth.example", {}, { reason: "Only sign in with Google login is available" }));
    const paid = classifySprint500Candidate(candidate("paid.example", {}, { reason: "Free profile unavailable, paid tariff required" }));
    const moderation = classifySprint500Candidate(candidate("moderation.example", {}, { reason: "Requires manual moderation before publishing" }));
    const accessBlocked = classifySprint500Candidate(candidate("blocked.example", {}, { reason: "HTTP 429 too many requests through this proxy" }));
    const emailTimeout = classifySprint500Candidate(candidate("email.example", {}, { reason: "Confirmation email timeout: magic link did not arrive" }));
    const captcha = classifySprint500Candidate(candidate("captcha.example", {}, { reason: "Unsupported captcha: Funcaptcha Arkose challenge" }));
    const unclear = classifySprint500Candidate(candidate("unclear.example", {}, { reason: "No registration form found after navigation" }));

    expect(phone.deferredReason).toBe("phone_required");
    expect(oauth.deferredReason).toBe("oauth_only");
    expect(paid.deferredReason).toBe("paid_required");
    expect(moderation.deferredReason).toBe("manual_moderation");
    expect(accessBlocked.deferredReason).toBe("access_blocked_403_429");
    expect(emailTimeout.deferredReason).toBe("email_confirmation_timeout");
    expect(captcha.deferredReason).toBe("unsupported_captcha");
    expect(unclear.deferredReason).toBe("unclear_form");
  });

  it("deduplicates domains and keeps the best representative", () => {
    const weak = candidate("www.dupe.example", {
      workbookInstructionEvidence: { exactRouteReady: false, placementType: "unknown" }
    });
    const strong = candidate("dupe.example", {
      workbookInstructionEvidence: {
        exactRouteReady: true,
        placementType: "profile",
        routeContract: "workbook_platform_contract:xenforo"
      }
    });

    const selected = selectSprint500Wave([weak, strong], { limit: 10 });

    expect(selected.eligible).toHaveLength(1);
    expect(selected.selected[0]?.candidateId).toBe("dupe.example-id");
  });

  it("builds workbook-scoped public-registration-reviewed entries", () => {
    const selected = selectSprint500Wave([
      candidate("b.example", {}),
      candidate("a.example", {})
    ], { limit: 10 });
    const digest = sprint500WorkbookDigest(["b.example", "a.example"]);
    const entries = buildSprint500PermissionEntries({ candidates: selected.permissionCandidates, digest });

    expect(entries.map((entry) => entry.domain)).toEqual(["a.example", "b.example"]);
    expect(entries[0]).toMatchObject({
      evidenceType: "public-registration-reviewed",
      evidenceReference: `workbook:${digest}`
    });
  });

  it("builds permission evidence for the full workbook cohort, not only the current runnable wave", () => {
    const selected = selectSprint500Wave([
      candidate("active.example", {}, {
        site: {
          ...candidate("active.example", {}).site!,
          status: "active"
        }
      }),
      candidate("missing-scenario.example", {}, { scenario: null }),
      candidate("wave.example", {})
    ], { limit: 1 });
    const entries = buildSprint500PermissionEntries({ candidates: selected.permissionCandidates, digest: selected.digest });

    expect(selected.selected.map((item) => item.domain)).toEqual(["wave.example"]);
    expect(entries.map((entry) => entry.domain)).toEqual(["active.example", "missing-scenario.example", "wave.example"]);
  });

  it("splits coordinator work into bounded chunks", () => {
    const selected = selectSprint500Wave(Array.from({ length: 25 }, (_, index) => candidate(`site-${index}.example`, {})), { limit: 25 });

    const chunks = sprint500CoordinatorChunks(selected.selected, 10);

    expect(chunks.map((chunk) => chunk.length)).toEqual([10, 10, 5]);
  });

  it("keeps candidate stage in selection and can filter a requested stage", () => {
    const profile = candidate("profile.example", {
      workbookInstructionEvidence: { exactRouteReady: false, placementType: "profile" }
    });
    const content = candidate("content.example", {
      workbookInstructionEvidence: { exactRouteReady: false, placementType: "content" }
    });

    const all = selectSprint500Wave([content, profile], { limit: 10 });
    const stageTwo = selectSprint500Wave([content, profile], { limit: 10, stage: 2 });

    expect(all.selected.map((item) => [item.domain, item.stage])).toEqual([
      ["profile.example", 2],
      ["content.example", 3]
    ]);
    expect(stageTwo.selected.map((item) => item.domain)).toEqual(["profile.example"]);
    expect(stageTwo.skipped).toMatchObject({ stage_3_not_requested: 1 });
  });

  it("does not select candidates blocked by fresh preflight evidence", () => {
    const blocked = candidate("blocked-preflight.example", {
      learningPreflight: {
        strategyVersion: 2,
        status: "terminal_blocked",
        checkedAt: FRESH_CHECKED_AT,
        reason: "HTTP 404"
      }
    });
    const needsPreflight = candidate("needs-preflight.example", {});

    const selected = selectSprint500Wave([blocked, needsPreflight], { limit: 10, now: NOW });
    const classification = classifySprint500Candidate(blocked, NOW);

    expect(classification).toMatchObject({
      readiness: "blocked",
      readinessReason: "HTTP 404",
      deferred: true,
      deferredReason: "unclear_form"
    });
    expect(selected.selected.map((item) => item.domain)).toEqual(["needs-preflight.example"]);
    expect(selected.skipped).toMatchObject({ unclear_form: 1 });
  });

  it("separates individual scenario and generic adapter repair from runnable waves", () => {
    const individual = classifySprint500Candidate(candidate("individual.example", {
      learningPreflight: {
        strategyVersion: 2,
        status: "individual_scenario_required",
        checkedAt: FRESH_CHECKED_AT,
        reason: "detected selectors are missing for description, link"
      }
    }), NOW);
    const generic = classifySprint500Candidate(candidate("generic-adapter.example", {
      learningPreflight: {
        strategyVersion: 2,
        status: "viable",
        checkedAt: FRESH_CHECKED_AT,
        reason: "Actionable public placement path detected"
      },
      admission: {
        registrationAdapter: "generic_exact_registration_v1",
        registration: { ready: true, readyWithoutCaptcha: true, readyWithCaptcha: false }
      }
    }), NOW);
    const exact = classifySprint500Candidate(candidate("exact-adapter.example", {
      admission: {
        registrationAdapter: "phpbb2_image_captcha_v1",
        registration: { ready: true, readyWithoutCaptcha: true, readyWithCaptcha: false }
      }
    }), NOW);

    expect(individual).toMatchObject({
      readiness: "individual_scenario_required",
      deferred: true,
      deferredReason: "individual_scenario_required"
    });
    expect(generic).toMatchObject({
      readiness: "adapter_required",
      deferred: true,
      deferredReason: "adapter_required"
    });
    expect(exact).toMatchObject({
      readiness: "registration_ready",
      deferred: false,
      deferredReason: null
    });
  });

  it("uses fresh readiness only and reports viable/family-blocked/placement-only honestly", () => {
    const stale = classifySprint500Candidate(candidate("stale.example", {
      learningPreflight: {
        strategyVersion: 2,
        status: "terminal_blocked",
        checkedAt: "2026-06-01T00:00:00.000Z",
        reason: "Old block"
      }
    }), NOW);
    const viable = classifySprint500Candidate(candidate("viable.example", {
      learningPreflight: {
        strategyVersion: 2,
        status: "viable",
        checkedAt: FRESH_CHECKED_AT,
        reason: "Actionable path detected"
      }
    }), NOW);
    const familyBlocked = classifySprint500Candidate(candidate("family-blocked.example", {
      familyPreflight: {
        status: "blocked",
        reason: "Family-wide 403 block",
        expiresAt: "2026-07-23T00:10:00.000Z"
      }
    }), NOW);
    const placementOnly = classifySprint500Candidate(candidate("placement-only.example", {}, {
      site: {
        ...candidate("placement-only.example", {}).site!,
        status: "placement_only"
      }
    }), NOW);

    expect(stale).toMatchObject({ readiness: "needs_preflight", deferred: false });
    expect(viable).toMatchObject({ readiness: "viable", deferred: true, deferredReason: "adapter_required" });
    expect(familyBlocked).toMatchObject({ readiness: "blocked", deferred: true, deferredReason: "access_blocked_403_429" });
    expect(placementOnly).toMatchObject({ eligible: false, deferredReason: "already_placed_or_active" });
  });
});

function candidate(domain: string, analysis: Record<string, unknown>, overrides: Partial<Sprint500Candidate> = {}): Sprint500Candidate {
  return {
    id: `${domain.replace(/^www\./, "")}-id`,
    domain,
    url: `https://${domain}/`,
    status: "testing",
    testStatus: "not_started",
    reason: null,
    analysis: {
      workbookMetadata: { linkTypes: ["profile"], publicExamples: [`https://${domain}/u/demo`] },
      workbookInstructionEvidence: { exactRouteReady: false, placementType: "profile" },
      capabilities: {},
      ...analysis
    },
    site: {
      id: `${domain.replace(/^www\./, "")}-site-id`,
      domain,
      url: `https://${domain}/`,
      status: "candidate",
      automationAllowed: false,
      permissionSource: null,
      permissionEvidence: [],
      placements: []
    },
    scenario: { status: "candidate", schema: {} },
    batch: { source: "management_workbook_contracts_v1" },
    ...overrides
  };
}
