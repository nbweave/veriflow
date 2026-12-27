import { describe, expect, it } from "vitest";
import { dedupeSiteCandidates } from "./site-candidate-canonical";

describe("canonical site candidate selection", () => {
  it("keeps the newest repaired candidate for a site", () => {
    const result = dedupeSiteCandidates([
      candidate("old", "2026-07-10T10:00:00.000Z", "manual_review"),
      candidate("fresh", "2026-07-12T18:00:00.000Z", "added"),
      { ...candidate("other", "2026-07-11T10:00:00.000Z", "added"), siteId: "other-site", domain: "other.example" }
    ]);

    expect(result.map((item) => item.id)).toEqual(["fresh", "other"]);
  });

  it("deduplicates domain-only candidates when siteId is missing", () => {
    expect(
      dedupeSiteCandidates([
        { id: "old", siteId: null, domain: "www.example.com", updatedAt: "2026-07-10T10:00:00.000Z" },
        { id: "new", siteId: null, domain: "example.com", updatedAt: "2026-07-12T10:00:00.000Z" }
      ]).map((item) => item.id)
    ).toEqual(["new"]);
  });

  it("deduplicates www and bare domains even when imports created different site ids", () => {
    expect(
      dedupeSiteCandidates([
        { id: "www", siteId: "site-www", domain: "www.example.com", updatedAt: "2026-07-10T10:00:00.000Z" },
        { id: "bare", siteId: "site-bare", domain: "example.com", updatedAt: "2026-07-12T10:00:00.000Z" }
      ]).map((item) => item.id)
    ).toEqual(["bare"]);
  });

  it("keeps an older explicit workbook instruction instead of a newer generic reset", () => {
    const instruction = {
      ...candidate("instruction", "2026-07-10T10:00:00.000Z", "manual_review"),
      analysis: {
        workbookInstructionEvidence: {
          actionable: true,
          exactRouteReady: true,
          confidence: 0.91,
          blockers: [],
          registrationUrls: ["https://same.example/signup"],
          editUrls: ["https://same.example/settings/profile"]
        }
      },
      draftSchema: {
        placementRecipe: {
          fingerprint: "workbook_instruction:profile",
          registrationUrls: ["https://same.example/signup"],
          editUrls: ["https://same.example/settings/profile"]
        }
      }
    };
    const genericReset = candidate("generic-reset", "2026-07-12T18:00:00.000Z", "added");

    expect(dedupeSiteCandidates([instruction, genericReset]).map((item) => item.id)).toEqual(["instruction"]);
  });

  it("does not prefer a confidence-only workbook recipe over a newer candidate", () => {
    const confidenceOnly = {
      ...candidate("confidence-only", "2026-07-10T10:00:00.000Z", "manual_review"),
      analysis: {
        workbookInstructionEvidence: { actionable: true, exactRouteReady: false, confidence: 0.93, blockers: [] }
      },
      draftSchema: {
        placementRecipe: {
          fingerprint: "workbook_instruction:profile",
          registrationUrls: ["https://same.example/signup"]
        }
      }
    };
    const newer = candidate("newer", "2026-07-12T18:00:00.000Z", "added");

    expect(dedupeSiteCandidates([confidenceOnly, newer]).map((item) => item.id)).toEqual(["newer"]);
  });

  it("does not revive an old scenario recipe when the current draft is generic", () => {
    const stale = {
      ...candidate("stale", "2026-07-10T10:00:00.000Z", "manual_review"),
      analysis: {
        workbookInstructionEvidence: { actionable: true, exactRouteReady: true, confidence: 0.93, blockers: [] }
      },
      draftSchema: { placementRecipe: { fingerprint: "generic:profile" } },
      scenario: {
        schema: {
          placementRecipe: {
            fingerprint: "workbook_instruction:profile",
            registrationUrls: ["https://same.example/signup"]
          }
        }
      }
    };
    const newer = candidate("newer", "2026-07-12T18:00:00.000Z", "added");

    expect(dedupeSiteCandidates([stale, newer]).map((item) => item.id)).toEqual(["newer"]);
  });

  it("does not prefer exact evidence when the current destination route disagrees", () => {
    const stale = {
      ...candidate("stale", "2026-07-10T10:00:00.000Z", "manual_review"),
      analysis: {
        workbookInstructionEvidence: {
          actionable: true,
          exactRouteReady: true,
          confidence: 0.93,
          blockers: [],
          registrationUrls: ["https://same.example/signup"],
          editUrls: ["https://same.example/settings/profile"]
        }
      },
      draftSchema: {
        placementRecipe: {
          fingerprint: "workbook_instruction:profile",
          registrationUrls: ["https://same.example/signup"],
          editUrls: ["https://same.example/different-profile"]
        }
      }
    };
    const newer = candidate("newer", "2026-07-12T18:00:00.000Z", "added");

    expect(dedupeSiteCandidates([stale, newer]).map((item) => item.id)).toEqual(["newer"]);
  });
});

function candidate(id: string, updatedAt: string, status: string) {
  return {
    id,
    siteId: "same-site",
    domain: "same.example",
    status,
    testStatus: status === "added" ? "not_started" : "manual_review",
    queuedTests: 0,
    failedTests: 0,
    manualReviewTests: status === "added" ? 0 : 1,
    updatedAt
  };
}
