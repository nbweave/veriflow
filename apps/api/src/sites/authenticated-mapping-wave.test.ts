import { describe, expect, it } from "vitest";
import {
  planAuthenticatedMappingWave,
  sprint500RegisteredEmailAccountId
} from "./authenticated-mapping-wave";

describe("authenticated mapping wave", () => {
  it("selects only untouched accounts with a succeeded registration job", () => {
    const result = planAuthenticatedMappingWave([
      candidate("ready"),
      candidate("no-job"),
      candidate("already-mapped", { authenticatedMapping: { status: "failed" } }),
      candidate("historical-mapping"),
      candidate("not-registered", { registrationProbe: { status: "failed" } })
    ], {
      successfulRegistrationCandidateIds: new Set(["ready", "already-mapped", "historical-mapping"]),
      attemptedMappingCandidateIds: new Set(["historical-mapping"])
    }, 10);

    expect(result.selected).toEqual([
      expect.objectContaining({ candidateId: "ready", action: "ready" })
    ]);
    expect(result.plans).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: "no-job", reason: expect.stringContaining("reusable mailbox") }),
      expect.objectContaining({ candidateId: "already-mapped", reason: expect.stringContaining("already has status failed") }),
      expect.objectContaining({ candidateId: "historical-mapping", reason: expect.stringContaining("never repeat") }),
      expect.objectContaining({ candidateId: "not-registered", reason: expect.stringContaining("successful registration") })
    ]));
  });

  it("honours the wave limit without changing the deterministic input order", () => {
    const result = planAuthenticatedMappingWave([candidate("first"), candidate("second")], {
      successfulRegistrationCandidateIds: new Set(["first", "second"]),
      attemptedMappingCandidateIds: new Set()
    }, 1);

    expect(result.selected.map((entry) => entry.candidateId)).toEqual(["first"]);
    expect(result.summary).toEqual({ ready: 2, skipped: 0 });
  });

  it("treats a stored placement map as prior mapping evidence", () => {
    const result = planAuthenticatedMappingWave([candidate("mapped", {
      authenticatedPlacementMap: { status: "navigation_only", profileUrl: "https://mapped.example/profile" }
    })], {
      successfulRegistrationCandidateIds: new Set(["mapped"]),
      attemptedMappingCandidateIds: new Set()
    }, 10);

    expect(result.selected).toEqual([]);
    expect(result.plans[0]?.reason).toContain("placement-map evidence");
  });

  it("links only a successful Sprint500 registration to its durable email credential", () => {
    expect(sprint500RegisteredEmailAccountId({
      registrationProbe: { status: "registered" },
      sprint500Registration: {
        status: "registered",
        emailAccountId: "email-1"
      }
    })).toBe("email-1");
    expect(sprint500RegisteredEmailAccountId({
      registrationProbe: { status: "failed" },
      sprint500Registration: {
        status: "registered",
        emailAccountId: "email-1"
      }
    })).toBeNull();
  });
});

function candidate(id: string, override: Record<string, unknown> = {}) {
  return {
    id,
    domain: `${id}.example`,
    analysis: {
      registrationProbe: {
        status: "registered",
        profileUrl: `https://${id}.example/home`,
        assignedUsername: "registered-owner",
        evidence: { url: `https://${id}.example/home`, fields: [], navigation: [] }
      },
      ...override
    }
  };
}
