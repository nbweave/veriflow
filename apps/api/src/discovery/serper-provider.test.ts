import { describe, expect, it } from "vitest";
import { buildSerperSearchRequest, readSerperOrganicLinks } from "./serper-provider";

describe("serper discovery provider", () => {
  it("builds a Google Search API request body without exposing credentials", () => {
    expect(buildSerperSearchRequest({ query: "saas forum", language: "EN", region: "US", results: 10, page: 3 })).toEqual({
      q: "saas forum",
      num: 10,
      page: 3,
      hl: "en",
      gl: "us"
    });
  });

  it("extracts unique organic result links", () => {
    expect(
      readSerperOrganicLinks({
        organic: [{ link: "https://example.com/thread" }, { link: "https://example.com/thread" }, { link: " " }, { link: "https://forum.example/post" }]
      })
    ).toEqual(["https://example.com/thread", "https://forum.example/post"]);
  });
});
