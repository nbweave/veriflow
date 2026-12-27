import { describe, expect, it } from "vitest";
import { canonicalEngineId, detectCanonicalEngine } from "./engine-adapter-registry";

describe("engine adapter registry", () => {
  it.each([
    ["phpBB", "phpbb"],
    ["WordPress comments", "wordpress"],
    ["Universal comments", "generic_comments"],
    ["DLE", "datalife_engine"]
  ])("normalizes %s to a stable routing identity", (input, expected) => {
    expect(canonicalEngineId(input)).toBe(expected);
  });

  it("uses the shared public-surface family detector", () => {
    expect(detectCanonicalEngine(
      "https://social.example/read-blog/one",
      '<main class="publisher-box-focus">WoWonder</main>'
    )).toBe("wowonder");
  });

  it("keeps generic comment surfaces distinct from known adapters", () => {
    expect(detectCanonicalEngine("https://blog.example/post", '<form id="commentform"></form>')).toBe("wordpress");
    expect(detectCanonicalEngine("https://example.test/post", "<textarea></textarea>", {
      hasGenericInteraction: true
    })).toBe("generic_comments");
  });
});
