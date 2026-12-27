import type { JobPurpose, JobStatus, SiteStatus } from "@prisma/client";
import { normalizeDomain } from "@veriflow/shared";
import { isInternalHarnessSite } from "./internal-sites";

export const PLACED_SITE_DEFINITION_VERSION = 2 as const;

const PLACEMENT_PRODUCING_PURPOSES = new Set<JobPurpose>([
  "production_placement",
  "scenario_smoke",
  "site_check",
  "candidate_test",
  "learning",
  "authenticated_placement",
  "cms_publication_canary"
]);

export interface CoherentPlacedEvidenceRow {
  siteId: string;
  projectId: string;
  status: string;
  site: {
    id: string;
    status: SiteStatus;
  };
  job: {
    siteId: string;
    projectId: string;
    status: JobStatus;
    purpose: JobPurpose;
  };
}

export interface PlacedSiteEvidenceRow extends CoherentPlacedEvidenceRow {
  id: string;
  jobId: string;
  placedAt: Date;
  site: CoherentPlacedEvidenceRow["site"] & {
    domain: string;
    url: string;
    notes: string | null;
    permissionSource: string | null;
  };
  job: CoherentPlacedEvidenceRow["job"] & {
    id: string;
  };
}

export interface PlacedSiteSummary {
  definitionVersion: typeof PLACED_SITE_DEFINITION_VERSION;
  snapshotAt: string;
  placedSiteCount: number;
  externalPlacedSiteCount: number;
  internalPlacedSiteCount: number;
  succeededPlacementRows: number;
  rawSucceededPlacementRows: number;
  placedSiteIds: string[];
  externalPlacedSiteIds: string[];
  internalPlacedSiteIds: string[];
  placedDomains: string[];
  succeededPlacementCountBySite: Record<string, number>;
  exclusions: {
    jobNotSucceeded: number;
    crossSite: number;
    crossProject: number;
    unsupportedPurpose: number;
    siteBroken: number;
    canonicalDuplicateSites: number;
  };
}

export function summarizePlacedSiteRows(rows: PlacedSiteEvidenceRow[], snapshotAt = new Date()): PlacedSiteSummary {
  const exclusions = {
    jobNotSucceeded: 0,
    crossSite: 0,
    crossProject: 0,
    unsupportedPurpose: 0,
    siteBroken: 0,
    canonicalDuplicateSites: 0
  };
  const accepted: PlacedSiteEvidenceRow[] = [];

  for (const row of rows) {
    const exclusion = placedEvidenceExclusion(row);
    if (exclusion) {
      exclusions[exclusion] += 1;
      continue;
    }
    accepted.push(row);
  }

  const countBySite = new Map<string, number>();
  const firstSiteByCanonicalDomain = new Map<string, PlacedSiteEvidenceRow["site"]>();
  for (const row of accepted) {
    countBySite.set(row.siteId, (countBySite.get(row.siteId) ?? 0) + 1);
    const canonicalDomain = canonicalPlacedDomain(row.site.domain);
    const existing = firstSiteByCanonicalDomain.get(canonicalDomain);
    if (!existing) firstSiteByCanonicalDomain.set(canonicalDomain, row.site);
    else if (existing.id !== row.siteId) exclusions.canonicalDuplicateSites += 1;
  }

  const placedSites = [...firstSiteByCanonicalDomain.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([domain, site]) => ({ domain, site, internal: isInternalHarnessSite(site) }));
  const external = placedSites.filter((entry) => !entry.internal);
  const internal = placedSites.filter((entry) => entry.internal);

  return {
    definitionVersion: PLACED_SITE_DEFINITION_VERSION,
    snapshotAt: snapshotAt.toISOString(),
    placedSiteCount: placedSites.length,
    externalPlacedSiteCount: external.length,
    internalPlacedSiteCount: internal.length,
    succeededPlacementRows: accepted.length,
    rawSucceededPlacementRows: rows.length,
    placedSiteIds: placedSites.map((entry) => entry.site.id),
    externalPlacedSiteIds: external.map((entry) => entry.site.id),
    internalPlacedSiteIds: internal.map((entry) => entry.site.id),
    placedDomains: placedSites.map((entry) => entry.domain),
    succeededPlacementCountBySite: Object.fromEntries(
      [...countBySite.entries()].sort(([left], [right]) => left.localeCompare(right))
    ),
    exclusions
  };
}

export function isCoherentPlacedEvidence(row: CoherentPlacedEvidenceRow) {
  return placedEvidenceExclusion(row) === null;
}

/** Historical product results remain valid if a Site is later marked broken. */
export function isCoherentPlacementResultEvidence(row: CoherentPlacedEvidenceRow) {
  return placedEvidenceExclusion(row, true) === null;
}

function placedEvidenceExclusion(row: CoherentPlacedEvidenceRow, allowBroken = false): "jobNotSucceeded" | "crossSite" | "crossProject" | "unsupportedPurpose" | "siteBroken" | null {
  if (row.job.status !== "succeeded") return "jobNotSucceeded";
  if (row.job.siteId !== row.siteId || row.site.id !== row.siteId) return "crossSite";
  if (row.job.projectId !== row.projectId) return "crossProject";
  if (!PLACEMENT_PRODUCING_PURPOSES.has(row.job.purpose)) return "unsupportedPurpose";
  if (!allowBroken && row.site.status === "broken") return "siteBroken";
  return null;
}

export function canonicalPlacedDomain(value: string) {
  return normalizeDomain(value).replace(/\.+$/, "");
}
