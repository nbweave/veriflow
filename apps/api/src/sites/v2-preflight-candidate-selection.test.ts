import { describe, expect, it } from "vitest";
import {
  isV2PreflightCandidateEligible,
  selectAllInactivePreflightCandidates,
  selectReadOnlyPreflightCandidates,
  selectWorkbookFamilyPreflightCandidates,
  selectV2PreflightCandidates,
  v2PreflightCandidatePriority,
  type V2PreflightSelectionCandidate
} from "./v2-preflight-candidate-selection";

function candidate(input: Partial<V2PreflightSelectionCandidate> & { id: string; domain: string }): V2PreflightSelectionCandidate {
  return {
    analysis: {},
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    site: { status: "candidate" },
    scenario: { status: "candidate" },
    ...input
  };
}

describe("v2 preflight candidate selection", () => {
  it("prioritizes a stored signup route before an exact registration form and a recoverable legacy row", () => {
    const stored = candidate({
      id: "stored",
      domain: "stored.example",
      analysis: { registrationMap: { discoveredEntryLinks: [{ url: "https://stored.example/signup", label: "Create account" }] } }
    });
    const exact = candidate({
      id: "exact",
      domain: "exact.example",
      analysis: { registrationMap: { fields: {
        email: { selector: "#email", source: "detected" },
        password: { selector: "#password", source: "detected" }
      } } }
    });
    const legacy = candidate({ id: "legacy", domain: "legacy.example" });

    expect(v2PreflightCandidatePriority(stored.analysis)).toBe(0);
    expect(v2PreflightCandidatePriority(exact.analysis)).toBe(1);
    expect(v2PreflightCandidatePriority(legacy.analysis)).toBe(2);
    expect(selectV2PreflightCandidates([legacy, exact, stored], 3).map((item) => item.id))
      .toEqual(["stored", "exact", "legacy"]);
  });

  it("excludes completed v2 rows, active pairs, and queued registration probes", () => {
    const v2 = candidate({ id: "v2", domain: "v2.example", analysis: { learningPreflight: { strategyVersion: 2 } } });
    const active = candidate({ id: "active", domain: "active.example", site: { status: "active" }, scenario: { status: "active" } });
    const queued = candidate({ id: "queued", domain: "queued.example", analysis: { registrationProbe: { status: "queued" } } });

    expect(isV2PreflightCandidateEligible(v2)).toBe(false);
    expect(isV2PreflightCandidateEligible(active)).toBe(false);
    expect(isV2PreflightCandidateEligible(queued)).toBe(false);
  });

  it("keeps the oldest representative for a duplicate domain and honors the limit", () => {
    const newer = candidate({ id: "newer", domain: "www.same.example", updatedAt: new Date("2026-02-01T00:00:00Z") });
    const older = candidate({ id: "older", domain: "same.example", updatedAt: new Date("2026-01-01T00:00:00Z") });
    const other = candidate({ id: "other", domain: "other.example", updatedAt: new Date("2026-03-01T00:00:00Z") });

    expect(selectV2PreflightCandidates([newer, other, older], 2).map((item) => item.id))
      .toEqual(["older", "other"]);
  });

  it("does not infer recoverability from historical reason prose", () => {
    for (const reason of ["HTTP 404", "No current registration or direct-submission form"]) {
      expect(isV2PreflightCandidateEligible(candidate({
        id: reason,
        domain: `${reason.length}.example`,
        analysis: { learningPreflight: { strategyVersion: 1, status: "terminal_blocked", reason } }
      }))).toBe(false);
    }
  });
});

describe("all-inactive preflight candidate selection", () => {
  it("excludes only an active site plus active scenario pair", () => {
    const active = candidate({ id: "active", domain: "active.example", site: { status: "active" }, scenario: { status: "active" } });
    const activeDraft = candidate({ id: "active-draft", domain: "draft.example", site: { status: "active" }, scenario: { status: "candidate" } });
    const inactive = candidate({ id: "inactive", domain: "inactive.example" });

    expect(selectAllInactivePreflightCandidates([active, activeDraft, inactive], 0, 10).map((item) => item.id))
      .toEqual(["active-draft", "inactive"]);
  });

  it("deduplicates bare and www domains before applying offset and limit", () => {
    const candidates = [
      candidate({ id: "b-new", domain: "www.b.example", updatedAt: new Date("2026-02-01T00:00:00Z") }),
      candidate({ id: "c", domain: "c.example" }),
      candidate({ id: "a", domain: "a.example" }),
      candidate({ id: "b-old", domain: "b.example", updatedAt: new Date("2026-01-01T00:00:00Z") })
    ];

    expect(selectAllInactivePreflightCandidates(candidates, 1, 2).map((item) => item.id))
      .toEqual(["b-old", "c"]);
  });

  it("is stable across input order and exposes offset for both selector modes", () => {
    const rows = [
      candidate({ id: "third", domain: "third.example" }),
      candidate({ id: "first", domain: "first.example" }),
      candidate({ id: "second", domain: "second.example" })
    ];
    const options = { selector: "all_inactive" as const, offset: 1, limit: 1 };
    expect(selectReadOnlyPreflightCandidates(rows, options).map((item) => item.id)).toEqual(["second"]);
    expect(selectReadOnlyPreflightCandidates([...rows].reverse(), options).map((item) => item.id)).toEqual(["second"]);
    expect(selectReadOnlyPreflightCandidates(rows, { selector: "v2", offset: 1, limit: 1 })).toHaveLength(1);
  });
});

describe("workbook-family preflight candidate selection", () => {
  it("selects supplied same-domain family surfaces and rejects roots, aliases and rows without examples", () => {
    const readBlog = candidate({
      id: "read-blog",
      domain: "social.example",
      draftSchema: { noLegacyTemplateWorkbookExampleUrls: ["https://social.example/read-blog/42"] }
    });
    const profile = candidate({
      id: "profile",
      domain: "community.example",
      draftSchema: { noLegacyTemplateWorkbookExampleUrls: ["https://community.example/users/alice"] }
    });
    const root = candidate({
      id: "root",
      domain: "root.example",
      draftSchema: { noLegacyTemplateWorkbookExampleUrls: ["https://root.example/"] }
    });
    const alias = candidate({
      id: "alias",
      domain: "wrong.example",
      draftSchema: { noLegacyTemplateWorkbookExampleUrls: ["https://actual.example/read-blog/42"] }
    });
    const noExample = candidate({ id: "none", domain: "none.example" });

    expect(selectWorkbookFamilyPreflightCandidates([root, alias, noExample, profile, readBlog], 0, 10).map((item) => item.id))
      .toEqual(["read-blog", "profile"]);
  });

  it("puts reusable fingerprints and exact forms first, deduplicates domains, and paginates", () => {
    const exact = candidate({
      id: "exact",
      domain: "exact.example",
      analysis: { registrationMap: { fields: {
        email: { selector: "#email", source: "detected" },
        password: { selector: "#password", source: "detected" }
      } } },
      draftSchema: {
        noLegacyTemplateWorkbookExampleUrls: ["https://exact.example/read-blog/1"],
        placementRecipe: { fingerprint: "read_blog_family:content" }
      }
    });
    const duplicate = candidate({
      id: "duplicate",
      domain: "www.exact.example",
      updatedAt: new Date("2025-01-01T00:00:00Z"),
      draftSchema: { noLegacyTemplateWorkbookExampleUrls: ["https://www.exact.example/read-blog/2"] }
    });
    const cohort = candidate({
      id: "cohort",
      domain: "cohort.example",
      draftSchema: { noLegacyTemplateWorkbookExampleUrls: ["https://cohort.example/profile/alice"] }
    });

    expect(selectReadOnlyPreflightCandidates([cohort, duplicate, exact], {
      selector: "workbook_family",
      offset: 1,
      limit: 1
    }).map((item) => item.id)).toEqual(["cohort"]);
  });
});
