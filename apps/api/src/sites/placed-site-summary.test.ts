import { describe, expect, it } from "vitest";
import { summarizePlacedSiteRows, type PlacedSiteEvidenceRow } from "./placed-site-summary";

describe("placed site summary", () => {
  it("counts coherent succeeded placements once per canonical site and does not require public or registration evidence", () => {
    const rows = [
      row({ id: "p-1", siteId: "site-a", domain: "www.example.com" }),
      row({ id: "p-2", siteId: "site-a", domain: "www.example.com" }),
      row({ id: "p-3", siteId: "site-b", domain: "example.com." }),
      row({ id: "p-4", siteId: "site-c", domain: "private.example" })
    ];

    const result = summarizePlacedSiteRows(rows, new Date("2026-07-22T00:00:00.000Z"));

    expect(result).toMatchObject({
      definitionVersion: 2,
      placedSiteCount: 2,
      externalPlacedSiteCount: 2,
      succeededPlacementRows: 4,
      rawSucceededPlacementRows: 4,
      exclusions: { canonicalDuplicateSites: 1 }
    });
    expect(result.placedDomains).toEqual(["example.com", "private.example"]);
    expect(result.succeededPlacementCountBySite).toEqual({ "site-a": 2, "site-b": 1, "site-c": 1 });
  });

  it("separates internal fixtures and excludes incoherent placement rows", () => {
    const rows = [
      row({ id: "external", siteId: "site-a", domain: "external.example" }),
      row({ id: "fixture", siteId: "fixture", domain: "fixture.harness.example.test" }),
      row({ id: "broken-site", siteId: "site-broken", domain: "broken.example", siteStatus: "broken" }),
      row({ id: "failed-job", siteId: "site-f", domain: "failed.example", jobStatus: "failed" }),
      row({ id: "cross-site", siteId: "site-x", domain: "cross.example", jobSiteId: "another-site" }),
      row({ id: "cross-project", siteId: "site-y", domain: "project.example", jobProjectId: "another-project" }),
      row({ id: "unsupported", siteId: "site-z", domain: "registration.example", purpose: "registration_probe" })
    ];

    const result = summarizePlacedSiteRows(rows);

    expect(result).toMatchObject({
      placedSiteCount: 2,
      externalPlacedSiteCount: 1,
      internalPlacedSiteCount: 1,
      succeededPlacementRows: 2,
      rawSucceededPlacementRows: 7,
      exclusions: {
        jobNotSucceeded: 1,
        crossSite: 1,
        crossProject: 1,
        unsupportedPurpose: 1,
        siteBroken: 1
      }
    });
  });
});

function row(input: {
  id: string;
  siteId: string;
  domain: string;
  jobStatus?: PlacedSiteEvidenceRow["job"]["status"];
  siteStatus?: PlacedSiteEvidenceRow["site"]["status"];
  jobSiteId?: string;
  projectId?: string;
  jobProjectId?: string;
  purpose?: PlacedSiteEvidenceRow["job"]["purpose"];
}): PlacedSiteEvidenceRow {
  const projectId = input.projectId ?? "project";
  return {
    id: input.id,
    siteId: input.siteId,
    projectId,
    jobId: `job-${input.id}`,
    status: "succeeded",
    placedAt: new Date("2026-07-22T00:00:00.000Z"),
    site: {
      id: input.siteId,
      status: input.siteStatus ?? "candidate",
      domain: input.domain,
      url: `https://${input.domain}`,
      notes: null,
      permissionSource: null
    },
    job: {
      id: `job-${input.id}`,
      siteId: input.jobSiteId ?? input.siteId,
      projectId: input.jobProjectId ?? projectId,
      status: input.jobStatus ?? "succeeded",
      purpose: input.purpose ?? "authenticated_placement"
    }
  };
}
