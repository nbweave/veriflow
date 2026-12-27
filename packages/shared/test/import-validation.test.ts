import { describe, expect, it } from "vitest";
import { findSecretLikeColumns, validateSiteImportRows } from "../src/import-validation.js";

describe("import validation", () => {
  it("rejects secret-like columns", () => {
    expect(findSecretLikeColumns(["url", "password", "api_key", "notes"])).toEqual(["password", "api_key"]);
  });

  it("requires URL protocol", () => {
    const issues = validateSiteImportRows([{ url: "example.com", status: "active", executorType: "playwright" }]);
    expect(issues[0]).toMatchObject({ field: "url" });
  });

  it("requires permission source for automation-ready sites", () => {
    const issues = validateSiteImportRows([
      { url: "https://example.com", status: "active", executorType: "playwright", automationAllowed: true }
    ]);

    expect(issues[0]).toMatchObject({ field: "automationAllowed" });
  });

  it("accepts legacy executor type", () => {
    const issues = validateSiteImportRows([
      { url: "https://example.com", status: "candidate", executorType: "legacy" }
    ]);

    expect(issues).toEqual([]);
  });
});
