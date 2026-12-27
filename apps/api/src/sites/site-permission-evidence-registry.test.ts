import { describe, expect, it } from "vitest";
import {
  parseSitePermissionEvidenceRegistry,
  permissionEvidenceMarker,
  SitePermissionEvidenceRegistryError
} from "./site-permission-evidence-registry";

describe("site permission evidence registry", () => {
  it("normalizes JSON entries, defaults to dry-run, and creates a stable provenance digest", () => {
    const input = {
      source: "owner approvals batch 2026-07-17",
      entries: [{
        domain: "https://WWW.Example.com/permission",
        evidenceType: "site-owner-approved",
        evidenceReference: "ticket OWNER-42",
        note: "Owner approved the documented automation flow"
      }]
    };

    const first = parseSitePermissionEvidenceRegistry(input);
    const second = parseSitePermissionEvidenceRegistry(input);

    expect(first.apply).toBe(false);
    expect(first.entries).toEqual([{
      domain: "example.com",
      evidenceType: "site-owner-approved",
      evidenceReference: "ticket OWNER-42",
      note: "Owner approved the documented automation flow",
      row: 1
    }]);
    expect(first.digest).toBe(second.digest);
    expect(permissionEvidenceMarker(first.digest)).toMatch(/^\[permission-evidence:[a-f0-9]{64}\]$/);
  });

  it("accepts CSV with snake_case evidence columns", () => {
    const result = parseSitePermissionEvidenceRegistry({
      source: "legal-register.csv",
      csv: [
        "domain,evidence_type,evidence_reference,note",
        "owned.example,owned,asset register A-19,internal property",
        "synthetic.example,synthetic,test harness declaration,"
      ].join("\n")
    });

    expect(result.entries).toEqual([
      expect.objectContaining({ domain: "owned.example", evidenceType: "owned", row: 2 }),
      expect.objectContaining({ domain: "synthetic.example", evidenceType: "synthetic", row: 3 })
    ]);
  });

  it("accepts a 500+ site registry in one validated batch", () => {
    const result = parseSitePermissionEvidenceRegistry({
      source: "authorized-501-site-batch",
      entries: Array.from({ length: 501 }, (_, index) => ({
        domain: `site-${index}.authorized.example`,
        evidenceType: "written-permission",
        evidenceReference: `agreement:${index}`
      }))
    });

    expect(result.entries).toHaveLength(501);
    expect(new Set(result.entries.map((item) => item.domain)).size).toBe(501);
  });

  it("accepts operator-reviewed public registration without ownership or CMS credentials", () => {
    const result = parseSitePermissionEvidenceRegistry({
      source: "public signup review",
      entries: [{
        domain: "community.example",
        evidenceType: "public-registration-reviewed",
        evidenceReference: "https://community.example/register"
      }]
    });

    expect(result.entries[0]).toMatchObject({
      evidenceType: "public-registration-reviewed",
      evidenceReference: "https://community.example/register"
    });
  });

  it.each([
    {
      name: "unknown evidence type",
      entries: [{ domain: "example.com", evidenceType: "operator-approved", evidenceReference: "ticket 1" }],
      field: "evidenceType"
    },
    {
      name: "duplicate normalized domain",
      entries: [
        { domain: "www.example.com", evidenceType: "owned", evidenceReference: "asset 1" },
        { domain: "https://example.com/path", evidenceType: "written-permission", evidenceReference: "letter 2" }
      ],
      field: "domain"
    },
    {
      name: "blank evidence reference",
      entries: [{ domain: "example.com", evidenceType: "owned", evidenceReference: "   " }],
      field: "evidenceReference"
    },
    {
      name: "unknown registry field",
      entries: [{ domain: "example.com", evidenceType: "owned", evidenceReference: "asset 1", activate: true }],
      field: "entry"
    }
  ])("rejects $name", ({ entries, field }) => {
    expect(() => parseSitePermissionEvidenceRegistry({ source: "test", entries })).toThrow(SitePermissionEvidenceRegistryError);
    try {
      parseSitePermissionEvidenceRegistry({ source: "test", entries });
    } catch (error) {
      expect(error).toBeInstanceOf(SitePermissionEvidenceRegistryError);
      expect((error as SitePermissionEvidenceRegistryError).issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ field })])
      );
    }
  });

  it("requires an explicit boolean apply flag", () => {
    expect(() => parseSitePermissionEvidenceRegistry({
      source: "test",
      apply: "true" as never,
      entries: [{ domain: "example.com", evidenceType: "owned", evidenceReference: "asset 1" }]
    })).toThrow(SitePermissionEvidenceRegistryError);
  });
});
