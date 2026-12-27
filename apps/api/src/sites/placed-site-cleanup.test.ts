import { describe, expect, it } from "vitest";
import {
  buildAuxiliaryDomainCleanupPlan,
  buildDiscoveryRunCleanupPlan,
  buildPlacedInventoryProtectionPlan,
  candidateHasInFlightCleanupWork,
  promotablePlacedCandidateIds,
  stableCleanupPlanSha256,
  stablePlanSha256
} from "./placed-site-cleanup";

describe("placed site inventory cleanup", () => {
  it("protects successful placement closure and canonical candidate provenance", () => {
    const result = buildPlacedInventoryProtectionPlan({
      placements: [{
        placementId: "placement-1",
        placementSiteId: "site-placed",
        placementDomain: "www.example.com",
        jobId: "job-success",
        jobSiteId: "site-job-side"
      }],
      sites: [
        { id: "site-placed", domain: "www.example.com" },
        { id: "site-alias", domain: "example.com." },
        { id: "site-job-side", domain: "job-side.example" },
        { id: "site-delete", domain: "delete.example" }
      ],
      candidates: [
        candidate({ id: "direct", siteId: "site-placed" }),
        candidate({ id: "scenario", scenarioSiteId: "site-job-side" }),
        candidate({ id: "domain", domain: "EXAMPLE.COM" }),
        candidate({ id: "job", jobIds: ["job-success"] }),
        candidate({ id: "learning", learningJobIds: ["job-success"] }),
        candidate({ id: "delete" })
      ]
    });

    expect(result.protectedSiteIds).toEqual(["site-placed"]);
    expect(result.deleteSiteIds).toEqual(["site-alias", "site-delete", "site-job-side"]);
    expect(result.protectedCandidateIds).toEqual(["direct", "domain", "job", "learning"]);
    expect(result.deleteCandidateIds).toEqual(["delete", "scenario"]);
  });

  it("produces a stable digest for object key order while preserving array order", () => {
    expect(stablePlanSha256({ b: 2, a: { d: 4, c: 3 } })).toBe(
      stablePlanSha256({ a: { c: 3, d: 4 }, b: 2 })
    );
    expect(stablePlanSha256({ values: ["a", "b"] })).not.toBe(
      stablePlanSha256({ values: ["b", "a"] })
    );
  });

  it("excludes the informational snapshot time but keeps cleanup evidence in the plan digest", () => {
    const first = {
      placedSummary: { snapshotAt: "2026-07-22T00:00:00.000Z", placedSiteIds: ["site-1"] },
      counts: { deleteSites: 199 }
    };
    const later = {
      ...first,
      placedSummary: { ...first.placedSummary, snapshotAt: "2026-07-22T00:00:05.000Z" }
    };
    expect(stableCleanupPlanSha256(first)).toBe(stableCleanupPlanSha256(later));
    expect(stableCleanupPlanSha256(first)).not.toBe(stableCleanupPlanSha256({
      ...later,
      placedSummary: { ...later.placedSummary, placedSiteIds: ["site-2"] }
    }));
  });

  it("promotes only candidates directly linked to a placed Site", () => {
    expect(promotablePlacedCandidateIds([
      candidate({ id: "direct", siteId: "site-placed" }),
      candidate({ id: "domain", domain: "placed.example" }),
      candidate({ id: "job", jobIds: ["job-success"] })
    ], ["site-placed"])).toEqual(["direct"]);
  });

  it("does not treat a stale testing label as in-flight without queued or active work", () => {
    const activeJobIds = new Set(["job-active"]);
    expect(candidateHasInFlightCleanupWork({
      queuedTests: 0,
      testStatus: "not_started",
      jobIds: ["job-terminal"],
      activeJobIds
    })).toBe(false);
    expect(candidateHasInFlightCleanupWork({
      queuedTests: 0,
      testStatus: "manual_review",
      jobIds: [],
      activeJobIds
    })).toBe(false);
    expect(candidateHasInFlightCleanupWork({
      queuedTests: 1,
      testStatus: "not_started",
      jobIds: [],
      activeJobIds
    })).toBe(true);
    expect(candidateHasInFlightCleanupWork({
      queuedTests: 0,
      testStatus: "not_started",
      jobIds: ["job-active"],
      activeJobIds
    })).toBe(true);
  });

  it("removes auxiliary rows outside retained domains and preserves canonical aliases", () => {
    const result = buildAuxiliaryDomainCleanupPlan({
      protectedCanonicalDomains: ["example.com"],
      discoveryCandidates: [
        auxiliaryCandidate({ id: "candidate-domain", domain: "WWW.EXAMPLE.COM." }),
        auxiliaryCandidate({ id: "candidate-delete", domain: "delete.example", runId: "run-delete" })
      ],
      discoveryExclusions: [
        auxiliaryExclusion({ id: "exclusion-source", sourceCandidateId: "candidate-delete" }),
        auxiliaryExclusion({ id: "exclusion-unlinked" })
      ],
      ahrefsMetricCaches: [
        auxiliaryRow({ id: "ahrefs-keep", domain: "example.com" }),
        auxiliaryRow({ id: "ahrefs-delete", domain: "delete.example" })
      ]
    });

    expect(result.retainedDiscoveryCandidateIds).toEqual(["candidate-domain"]);
    expect(result.deleteDiscoveryCandidateIds).toEqual(["candidate-delete"]);
    expect(result.retainedAhrefsMetricCacheIds).toEqual(["ahrefs-keep"]);
    expect(result.deleteAhrefsMetricCacheIds).toEqual(["ahrefs-delete"]);
    expect(result.affectedDiscoveryRunIds).toEqual(["run-delete"]);
    expect(result.sourceExclusionIdsToNull).toEqual(["exclusion-source"]);
    expect(result.blockers.total).toBe(0);
  });

  it("fails closed for candidate or metric rows without a canonical domain", () => {
    const result = buildAuxiliaryDomainCleanupPlan({
      protectedCanonicalDomains: ["placed.example"],
      discoveryCandidates: [
        auxiliaryCandidate({ id: "candidate-invalid", domain: " " })
      ],
      discoveryExclusions: [],
      ahrefsMetricCaches: [auxiliaryRow({ id: "ahrefs-invalid", domain: " " })]
    });

    expect(result.blockers.unresolvedDomains).toEqual([
      { entity: "AhrefsMetricCache", id: "ahrefs-invalid", reason: "missing_domain" },
      { entity: "DiscoveryCandidate", id: "candidate-invalid", reason: "missing_domain" }
    ]);
    expect(result.blockers.total).toBe(2);
  });

  it("includes retained row content hashes in auxiliary evidence digest", () => {
    const base = {
      protectedCanonicalDomains: ["placed.example"],
      discoveryCandidates: [
        auxiliaryCandidate({ id: "candidate", domain: "placed.example", rowSha256: "hash-a" }),
        auxiliaryCandidate({ id: "candidate-delete", domain: "delete.example", rowSha256: "delete-a" })
      ],
      discoveryExclusions: [],
      ahrefsMetricCaches: []
    };
    const first = buildAuxiliaryDomainCleanupPlan(base);
    const changed = buildAuxiliaryDomainCleanupPlan({
      ...base,
      discoveryCandidates: [
        auxiliaryCandidate({ id: "candidate", domain: "placed.example", rowSha256: "hash-b" }),
        auxiliaryCandidate({ id: "candidate-delete", domain: "delete.example", rowSha256: "delete-b" })
      ]
    });
    expect(first.retainedEvidenceDigest).not.toBe(changed.retainedEvidenceDigest);
    expect(first.deleteEvidenceDigest).not.toBe(changed.deleteEvidenceDigest);
  });

  it("deletes only empty terminal discovery runs and recalculates surviving run stats", () => {
    const result = buildDiscoveryRunCleanupPlan({
      runs: [
        { id: "run-empty", status: "completed", stats: { totalCandidates: 1 }, rowSha256: "run-empty-hash" },
        { id: "run-fixture", status: "completed", stats: { totalCandidates: 2, sources: [{ source: "manual" }], custom: true }, rowSha256: "run-fixture-hash" },
        { id: "run-active", status: "running", stats: { totalCandidates: 1 }, rowSha256: "run-active-hash" },
        {
          id: "run-stable",
          status: "completed",
          stats: { totalCandidates: 1, byStatus: { accepted: 1 }, byReason: {}, bySource: { fixture: 1 }, sources: [] },
          rowSha256: "run-stable-hash"
        }
      ],
      candidates: [
        discoveryRunCandidate({ id: "delete-empty", runId: "run-empty", status: "rejected" }),
        discoveryRunCandidate({ id: "keep-fixture", runId: "run-fixture", status: "accepted", source: "fixture" }),
        discoveryRunCandidate({ id: "delete-fixture", runId: "run-fixture", status: "rejected", source: "manual", rejectionReason: "bad" }),
        discoveryRunCandidate({ id: "delete-active", runId: "run-active", status: "found" }),
        discoveryRunCandidate({ id: "keep-stable", runId: "run-stable", status: "accepted", source: "fixture" })
      ],
      deleteCandidateIds: ["delete-empty", "delete-fixture", "delete-active"]
    });

    expect(result.deleteRunIds).toEqual(["run-empty"]);
    expect(result.deleteRunEvidenceDigest).toBe(stablePlanSha256([["run-empty", "run-empty-hash"]]));
    expect(result.statsUpdates).toEqual([
      {
        id: "run-active",
        beforeRowSha256: "run-active-hash",
        stats: { totalCandidates: 0, byStatus: {}, byReason: {}, bySource: {}, sources: [] }
      },
      {
        id: "run-fixture",
        beforeRowSha256: "run-fixture-hash",
        stats: {
          totalCandidates: 1,
          byStatus: { accepted: 1 },
          byReason: {},
          bySource: { fixture: 1 },
          sources: [{ source: "manual" }],
          custom: true
        }
      }
    ]);
  });
});

function candidate(input: {
  id: string;
  domain?: string;
  siteId?: string | null;
  scenarioSiteId?: string | null;
  jobIds?: string[];
  learningJobIds?: string[];
}) {
  return {
    id: input.id,
    domain: input.domain ?? `${input.id}.example`,
    siteId: input.siteId ?? null,
    scenarioSiteId: input.scenarioSiteId ?? null,
    jobIds: input.jobIds ?? [],
    learningJobIds: input.learningJobIds ?? []
  };
}

function auxiliaryRow(input: { id: string; domain: string | null; rowSha256?: string }) {
  return {
    id: input.id,
    domain: input.domain,
    rowSha256: input.rowSha256 ?? `hash:${input.id}`
  };
}

function auxiliaryCandidate(input: {
  id: string;
  domain: string | null;
  runId?: string;
  rowSha256?: string;
}) {
  return {
    ...auxiliaryRow(input),
    runId: input.runId ?? "run-keep"
  };
}

function auxiliaryExclusion(input: {
  id: string;
  sourceCandidateId?: string | null;
}) {
  return {
    id: input.id,
    sourceCandidateId: input.sourceCandidateId ?? null,
    rowSha256: `hash:${input.id}`
  };
}

function discoveryRunCandidate(input: {
  id: string;
  runId: string;
  status: string;
  source?: string;
  rejectionReason?: string | null;
}) {
  return {
    id: input.id,
    runId: input.runId,
    status: input.status,
    source: input.source ?? "manual",
    rejectionReason: input.rejectionReason ?? null
  };
}
