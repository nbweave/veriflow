import { describe, expect, it } from "vitest";
import { selectDiscoursePublicProfileSummaryUrl } from "./browser-discourse-registration-contract-observer";

const registrationUrl = "https://community.example/discuss/signup";
const candidateUrl = "https://community.example/discuss/t/a-topic/42";

describe("Discourse public profile GET-only fallback", () => {
  it("uses an observed exact summary link from the same Discourse application", () => {
    expect(selectDiscoursePublicProfileSummaryUrl([
      "https://community.example/discuss/u/existing-member/summary"
    ], candidateUrl, registrationUrl)).toBe("https://community.example/discuss/u/existing-member/summary");
  });

  it("derives only the summary sibling of an observed same-origin member root", () => {
    expect(selectDiscoursePublicProfileSummaryUrl([
      "https://community.example/discuss/u/existing-member"
    ], candidateUrl, registrationUrl)).toBe("https://community.example/discuss/u/existing-member/summary");
  });

  it.each([
    ["cross-origin profile", ["https://other.example/discuss/u/member/summary"], candidateUrl],
    ["wrong application prefix", ["https://community.example/u/member/summary"], candidateUrl],
    ["query-bearing profile", ["https://community.example/discuss/u/member/summary?tab=activity"], candidateUrl],
    ["hash-bearing profile", ["https://community.example/discuss/u/member/summary#about"], candidateUrl],
    ["non-summary profile child", ["https://community.example/discuss/u/member/preferences"], candidateUrl],
    ["unsafe username", ["https://community.example/discuss/u/member%2Fother"], candidateUrl],
    ["cross-origin candidate", ["https://community.example/discuss/u/member/summary"], "https://www.community.example/discuss/t/a-topic/42"]
  ])("rejects %s", (_reason, hrefs, source) => {
    expect(selectDiscoursePublicProfileSummaryUrl(hrefs, source, registrationUrl)).toBeNull();
  });
});
