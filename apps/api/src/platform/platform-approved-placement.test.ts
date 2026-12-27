import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { APPROVED_PLACEMENT_SCHEMA_VERSION, normalizeApprovedPlacementMaterialization } from "./platform-approved-placement";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

describe("approved placement materialization", () => {
  it("freezes exact same-domain approved content containing the target", () => {
    const value = normalizeApprovedPlacementMaterialization({
      schemaVersion: APPROVED_PLACEMENT_SCHEMA_VERSION,
      domain: "SITE.TEST",
      contextUrl: "https://site.test/t/topic/1",
      title: " Approved title ",
      renderedContent: "Approved body https://target.test/path",
      approvalRef: "forum-approval-1",
      snapshotHash: hash("snapshot"),
      contentHash: hash("content"),
    }, { domain: "site.test", targetUrl: "https://target.test/path" });

    expect(value).toEqual(expect.objectContaining({ domain: "site.test", title: "Approved title" }));
    expect(Object.isFrozen(value)).toBe(true);
  });

  it("rejects cross-domain context and content without the exact target", () => {
    const base = {
      schemaVersion: APPROVED_PLACEMENT_SCHEMA_VERSION,
      domain: "site.test",
      contextUrl: "https://site.test/t/topic/1",
      title: null,
      renderedContent: "Approved body",
      approvalRef: "forum-approval-1",
      snapshotHash: hash("snapshot"),
      contentHash: hash("content"),
    };
    expect(() => normalizeApprovedPlacementMaterialization({ ...base, contextUrl: "https://other.test/t/1" }, { domain: "site.test" })).toThrow("APPROVED_PLACEMENT_CONTEXT_INVALID");
    expect(() => normalizeApprovedPlacementMaterialization(base, { domain: "site.test", targetUrl: "https://target.test/path" })).toThrow("APPROVED_PLACEMENT_TARGET_MISSING");
  });
});
