import { describe, expect, it, vi } from "vitest";
import {
  buildClientProjectWhere,
  buildDashboardCandidateDecisionData,
  summarizeDashboardResources
} from "./dashboard.service";

describe("dashboard client-facing filters", () => {
  it("excludes smoke-only projects from active project counters", () => {
    expect(buildClientProjectWhere(["queued", "running"])).toEqual({
      status: { in: ["queued", "running"] },
      NOT: {
        jobs: {
          some: {
            selectionReason: {
              startsWith: "scenario_smoke:"
            }
          }
        }
      }
    });
  });

  it("keeps the public-link target and deficit tied to confirmed links, not candidates or contracts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-18T12:30:00.000Z"));
    try {
      const result = buildDashboardCandidateDecisionData([
        {
          id: "candidate-1",
          domain: "forum.example",
          status: "added",
          testStatus: "not_started",
          updatedAt: new Date("2026-07-18T12:00:00.000Z"),
          analysis: {
            learningPreflight: {
              version: 1,
              status: "viable",
              checkedAt: "2026-07-18T12:00:00.000Z",
              reason: "Current public registration form observed",
              score: 80,
              signals: []
            },
            registrationMap: {
              extendedRegistration: { kind: "discourse_standard_signup_v1" }
            },
            registrationProbe: { status: "registered" }
          }
        }
      ], { target: 500, confirmedPublicLinks: 22 });

      expect(result.log).toMatchObject({ total: 1, entries: [{ stage: "registration_succeeded" }] });
      expect(result.funnel).toMatchObject({
        target: 500,
        deficit: 478,
        stages: {
          candidates: 1,
          exactContracts: 1,
          viablePreflight: 1,
          registrationSucceeded: 1,
          confirmedPublicLinks: 22
        }
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes placement-ready proxy pool separately from site counters", () => {
    expect(
      summarizeDashboardResources({
        placementReadyProxyEndpoints: 5,
        failedProxyEndpoints: 16,
        totalProxyEndpoints: 21
      })
    ).toEqual({
      proxies: {
        active: 5,
        failed: 16,
        total: 21
      }
    });
  });
});
