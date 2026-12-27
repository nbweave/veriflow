import { describe, expect, it } from "vitest";
import { buildCandidateDecisionEvent, buildCandidateDecisionLog, summarizeConfirmedPublicLinkFunnel } from "./candidate-decision-log";

const now = new Date("2026-07-18T12:00:00.000Z");

describe("candidate decision log", () => {
  it("accepts only named strict contract records and drives the next read-only decision", () => {
    const generic = buildCandidateDecisionEvent(candidate("generic", {
      registrationMap: { mode: "registration", registrationUrl: "https://generic.example/register" }
    }), now);
    const exact = buildCandidateDecisionEvent(candidate("exact", {
      registrationMap: {
        mode: "registration",
        extendedRegistration: { kind: "wordpress_standard_password_reset_v1", registrationUrl: "https://exact.example/wp-login.php?action=register" }
      }
    }), now);

    expect(generic).toMatchObject({
      stage: "candidate",
      nextDecision: "compile_exact_contract",
      exactContract: { present: false, sources: [] }
    });
    expect(exact).toMatchObject({
      stage: "exact_contract",
      nextDecision: "refresh_preflight",
      exactContract: { present: true, sources: ["extendedRegistration"] }
    });
  });

  it("records registration outcomes without allowing them to masquerade as public-link proof", () => {
    const registered = buildCandidateDecisionEvent(candidate("registered", {
      learningPreflight: viable(),
      registrationMap: { extendedRegistration: { kind: "discourse_standard_signup_v1" } },
      registrationProbe: { status: "registered", registrationAdapter: "discourse_standard_signup_v1" }
    }), now);
    const failed = buildCandidateDecisionEvent(candidate("failed", {
      registrationMap: { observedForumRegistration: { kind: "phpbb3_standard_v1" } },
      registrationProbe: { status: "failed", reason: "Email confirmation timed out" }
    }), now);

    expect(registered).toMatchObject({
      stage: "registration_succeeded",
      nextDecision: "verify_public_link",
      registration: { outcome: "succeeded", adapter: "discourse_standard_signup_v1" }
    });
    expect(failed).toMatchObject({
      stage: "registration_failed",
      nextDecision: "repair_registration",
      registration: { outcome: "failed", reason: "Email confirmation timed out" }
    });
  });

  it("keeps stale preflight out of the viable stage and uses independently confirmed links for target deficit", () => {
    const events = buildCandidateDecisionLog([
      candidate("viable", { learningPreflight: viable(), registrationMap: { genericExactRegistration: { kind: "generic_exact_registration_v1" } } }),
      candidate("stale", {
        learningPreflight: { ...viable(), checkedAt: "2026-07-15T00:00:00.000Z" },
        registrationMap: { familyBrowserContract: { kind: "smf_dle_browser_registration_v1" } }
      }),
      candidate("pending", { registrationMap: { bbpressRegistration: { kind: "bbpress_wordpress_stock_registration_v1" } }, registrationProbe: { status: "queued" } })
    ], now);
    const funnel = summarizeConfirmedPublicLinkFunnel(events, { target: 500, confirmedPublicLinks: 22 });

    expect(events.map((event) => event.domain)).toEqual(["pending.example", "stale.example", "viable.example"]);
    expect(events.find((event) => event.candidateId === "stale")).toMatchObject({
      stage: "exact_contract",
      freshPreflight: { status: "missing_or_expired" }
    });
    expect(funnel).toEqual({
      version: 1,
      target: 500,
      deficit: 478,
      stages: {
        candidates: 3,
        exactContracts: 3,
        viablePreflight: 1,
        registrationPending: 1,
        registrationSucceeded: 0,
        registrationFailed: 0,
        confirmedPublicLinks: 22
      },
      registrationOutcomes: { not_started: 2, pending: 1, succeeded: 0, failed: 0 }
    });
  });
});

function candidate(id: string, analysis: Record<string, unknown>) {
  return {
    id,
    domain: `${id}.example`,
    status: "added",
    testStatus: "not_started",
    analysis,
    updatedAt: now
  };
}

function viable() {
  return {
    version: 1,
    status: "viable",
    checkedAt: now.toISOString(),
    reason: "Actionable public placement path detected",
    score: 80,
    signals: []
  };
}
