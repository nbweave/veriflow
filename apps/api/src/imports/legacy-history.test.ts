import { describe, expect, it } from "vitest";
import { parseLegacyHistoryNdjson, placementMappingIssues } from "./legacy-history";

describe("legacy history import", () => {
  it("parses error artifacts and reports incomplete placement mappings", () => {
    const records = parseLegacyHistoryNdjson([
      JSON.stringify({ sourceRef: "error:1", kind: "error", domain: "Example.COM", raw: { file: "one.jpg" } }),
      JSON.stringify({ sourceRef: "placement:1", kind: "placement", domain: "example.com", raw: { line: 1 } })
    ].join("\n"));
    expect(records[0].domain).toBe("example.com");
    expect(placementMappingIssues(records[0])).toEqual([]);
    expect(placementMappingIssues(records[1])).toEqual(["target_url_missing_or_invalid", "placed_url_missing_or_invalid"]);
  });

  it("rejects records without a stable source reference", () => {
    expect(() => parseLegacyHistoryNdjson(JSON.stringify({ kind: "error" }))).toThrow("missing sourceRef");
  });
});
