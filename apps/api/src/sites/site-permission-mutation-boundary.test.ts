import { describe, expect, it } from "vitest";
import {
  automationEnableReason,
  directPermissionSourceMutationReason,
  permissionSourceImportColumnReason
} from "./site-permission-mutation-boundary";

describe("site permission mutation boundary", () => {
  it("rejects direct permissionSource fields even when the value is blank", () => {
    expect(directPermissionSourceMutationReason({ permissionSource: "" })).toMatch(/permission-evidence\/intake/);
    expect(directPermissionSourceMutationReason({ notes: "ordinary update" })).toBeNull();
  });

  it.each(["permissionSource", "permission_source", "Permission Source"])(
    "rejects the legacy import column %s",
    (column) => expect(permissionSourceImportColumnReason(["url", column])).toMatch(/permission-evidence\/intake/)
  );

  it("requires existing verified evidence before automation can be enabled", () => {
    expect(automationEnableReason({ permissionSource: "workbook provenance" }, true)).toMatch(/verified permission evidence/);
    expect(automationEnableReason({ permissionSource: "written-permission: agreement-7" }, true)).toBeNull();
    expect(automationEnableReason({ permissionSource: null }, false)).toBeNull();
  });
});
