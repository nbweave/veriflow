import { describe, expect, it } from "vitest";
import { selectCandidateReanalysisEntryUrl } from "./candidate-reanalysis-entry";

describe("candidate re-analysis entry", () => {
  it("uses an exactly observed MyBB registration link instead of inferring it from bare member.php", () => {
    expect(selectCandidateReanalysisEntryUrl({
      url: "https://forum.example/community/member.php?action=profile&uid=42",
      draftSchema: {},
      analysis: {
        admission: { engine: "mybb" },
        registrationMap: {
          registrationUrl: "https://forum.example/community/member.php",
          discoveredEntryLinks: [
            { url: "https://forum.example/community/member.php?action=register", label: "Register" }
          ]
        }
      }
    })).toBe("https://forum.example/community/member.php?action=register");
  });

  it("does not synthesize a MyBB registration route without explicit family and exact-link evidence", () => {
    const input = {
      url: "https://forum.example/community/member.php?action=profile&uid=42",
      draftSchema: {},
      analysis: {
        registrationMap: {
          registrationUrl: "https://forum.example/community/member.php",
          discoveredEntryLinks: [{ url: "https://forum.example/community/member.php?action=register" }]
        }
      }
    };
    expect(selectCandidateReanalysisEntryUrl(input)).toBe(input.url);

    const extraQuery = {
      ...input,
      analysis: {
        admission: { engine: "mybb" },
        registrationMap: {
          registrationUrl: "https://forum.example/community/member.php",
          discoveredEntryLinks: [{ url: "https://forum.example/community/member.php?action=register&next=admin" }]
        }
      }
    };
    expect(selectCandidateReanalysisEntryUrl(extraQuery)).toBe(input.url);
  });

  it("does not use cross-origin, HTTP, or non-bare historical MyBB routes", () => {
    for (const registrationUrl of [
      "http://forum.example/community/member.php",
      "https://forum.example/community/member.php?sid=stale",
      "https://forum.example/community/not-member.php"
    ]) {
      const input = {
        url: "https://forum.example/community/member.php?action=profile&uid=42",
        draftSchema: {},
        analysis: {
          admission: { engine: "mybb" },
          registrationMap: {
            registrationUrl,
            discoveredEntryLinks: [{ url: "https://forum.example/community/member.php?action=register" }]
          }
        }
      };
      expect(selectCandidateReanalysisEntryUrl(input)).toBe(input.url);
    }
  });

  it("uses the exact /register route for a same-site read-blog family example", () => {
    expect(selectCandidateReanalysisEntryUrl({
      url: "https://www.social.example/",
      draftSchema: {
        placementRecipe: {
          fingerprint: "read_blog_family:content",
          registrationUrls: ["/register"],
          publicUrlExamples: ["https://social.example/read-blog/42"]
        }
      }
    })).toBe("https://www.social.example/register");
  });

  it("keeps the original URL when only a sibling domain proves the family", () => {
    expect(selectCandidateReanalysisEntryUrl({
      url: "https://social.example/",
      draftSchema: {
        placementRecipe: {
          fingerprint: "read_blog_family:content",
          registrationUrls: ["/register"],
          publicUrlExamples: ["https://sibling.example/read-blog/42"]
        }
      }
    })).toBe("https://social.example/");
  });

  it("does not accept external or non-exact registration routes", () => {
    for (const registrationUrl of ["https://external.example/register", "/signup", "/register?next=admin"]) {
      expect(selectCandidateReanalysisEntryUrl({
        url: "https://social.example/",
        draftSchema: {
          placementRecipe: {
            fingerprint: "read_blog_family:content",
            registrationUrls: [registrationUrl],
            publicUrlExamples: ["https://social.example/read-blog/42"]
          }
        }
      })).toBe("https://social.example/");
    }
  });

  it("does not infer /register for an unrelated family", () => {
    expect(selectCandidateReanalysisEntryUrl({
      url: "https://social.example/",
      draftSchema: {
        placementRecipe: {
          fingerprint: "profile:generic",
          registrationUrls: ["/register"],
          publicUrlExamples: ["https://social.example/read-blog/42"]
        }
      }
    })).toBe("https://social.example/");
  });
});
