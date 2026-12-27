import { describe, expect, it } from "vitest";
import {
  candidateAutoQueueSiblingSignatures,
  candidatePlacementFamilyFingerprint,
  placementFamilyFingerprintsWithMinimumDomains,
  scoreWorkbookCandidateForQueue
} from "./site-candidate-workbook-priority";

describe("workbook candidate queue priority", () => {
  it("prioritizes public profile examples over content examples", () => {
    const profile = scoreWorkbookCandidateForQueue(
      candidate({
        noLegacyTemplateWorkbookExampleUrls: ["https://example.com/users/maya-bennett"]
      })
    );
    const content = scoreWorkbookCandidateForQueue(
      candidate({
        noLegacyTemplateWorkbookExampleUrls: ["https://example.com/blog/how-to-build-links"]
      })
    );

    expect(profile.score).toBeGreaterThan(content.score);
    expect(profile.reasons).toContain("examples:profile");
    expect(content.reasons).toContain("examples:content");
  });

  it("recognizes query-based forum examples as content", () => {
    const scored = scoreWorkbookCandidateForQueue(
      candidate({
        noLegacyTemplateWorkbookExampleUrls: ["http://design-fixture-a.example/?responsesPage=2&post_id=267192&p=forum_post&forum_id=9"]
      })
    );

    expect(scored.reasons).toContain("examples:content");
  });

  it("recognizes asp.net profile examples as profile examples", () => {
    const scored = scoreWorkbookCandidateForQueue(
      candidate({
        noLegacyTemplateWorkbookExampleUrls: ["https://forum-fixture-e.example/profile.aspx?id=08dc26ed5b55f7b1ab60301a0861f1cc"]
      })
    );

    expect(scored.reasons).toContain("examples:profile");
  });

  it("uses placement recipes when examples are stored there", () => {
    const profile = scoreWorkbookCandidateForQueue(
      candidate({
        placementRecipe: {
          placementType: "profile",
          publicUrlExamples: ["https://bio-fixture-a.example/example-project"]
        }
      })
    );
    const content = scoreWorkbookCandidateForQueue(
      candidate({
        placementRecipe: {
          placementType: "content",
          publicUrlExamples: ["https://example.com/read-blog/1371"]
        }
      })
    );

    expect(profile.score).toBeGreaterThan(content.score);
    expect(profile.reasons).toEqual(expect.arrayContaining(["recipe:profile", "examples:profile"]));
    expect(content.reasons).toEqual(expect.arrayContaining(["recipe:content", "examples:content"]));
  });

  it("deprioritizes direct submission candidates", () => {
    const registration = scoreWorkbookCandidateForQueue(candidate({ noLegacyTemplateWorkbookExampleUrls: ["https://example.com/users/maya"] }));
    const directSubmission = scoreWorkbookCandidateForQueue({
      ...candidate({ noLegacyTemplateWorkbookExampleUrls: ["https://example.com/users/maya"] }),
      analysis: {
        registrationMap: {
          mode: "direct_submission"
        }
      }
    });

    expect(registration.score).toBeGreaterThan(directSubmission.score);
    expect(directSubmission.reasons).toContain("mode:direct_submission");
  });

  it("penalizes candidates without public examples", () => {
    const scored = scoreWorkbookCandidateForQueue(candidate({}));

    expect(scored.score).toBeLessThan(0);
    expect(scored.reasons).toContain("examples:none");
  });

  it("uses a separate sibling block signature for candidates without examples", () => {
    expect(candidateAutoQueueSiblingSignatures(candidate({}))).toEqual(["example.com|examples:none"]);
    expect(candidateAutoQueueSiblingSignatures(candidate({ noLegacyTemplateWorkbookExampleUrls: ["https://example.com/users/maya"] }))).toEqual([
      "example.com|example:https://example.com/users/maya"
    ]);
  });

  it("normalizes workbook example signatures before blocking siblings", () => {
    expect(candidateAutoQueueSiblingSignatures(candidate({ noLegacyTemplateWorkbookExampleUrls: ["https://www.example.com/users/maya/?b=2&a=1#bio"] }))).toEqual([
      "example.com|example:https://example.com/users/maya?a=1&b=2"
    ]);
  });

  it("reads a shared placement fingerprint from the queued scenario before the older draft", () => {
    const input = {
      ...candidate({ noLegacyTemplateWorkbookExampleUrls: ["https://site.example/read-blog/1"] }),
      scenario: {
        schema: {
          kind: "playwright_steps",
          placementRecipe: { fingerprint: "read_blog_family:content" },
          steps: []
        }
      }
    };

    expect(candidatePlacementFamilyFingerprint(input)).toBe("read_blog_family:content");
  });

  it("derives the read-blog family from workbook evidence before a recipe exists", () => {
    expect(candidatePlacementFamilyFingerprint(candidate({ noLegacyTemplateWorkbookExampleUrls: ["https://site.example/read-blog/42"] }))).toBe(
      "read_blog_family:content"
    );
  });

  it("opens a family circuit only after failures on two different domains", () => {
    const failed = (domain: string) => ({
      ...candidate({ placementRecipe: { fingerprint: "read_blog_family:content" } }),
      domain
    });

    expect(placementFamilyFingerprintsWithMinimumDomains([failed("one.example")], 2)).toEqual(new Set());
    expect(placementFamilyFingerprintsWithMinimumDomains([failed("one.example"), failed("two.example")], 2)).toEqual(
      new Set(["read_blog_family:content"])
    );
  });
});

function candidate(schema: Record<string, unknown>) {
  return {
    domain: "example.com",
    analysis: {
      registrationMap: {
        mode: "registration"
      }
    },
    draftSchema: {
      kind: "playwright_steps",
      steps: [],
      ...schema
    }
  };
}
