import { describe, expect, it, vi } from "vitest";
import { SiteLaboratoryService } from "./site-laboratory.service";
import { READINESS_CASES, readinessFixture, type ReadinessCase } from "./site-laboratory-readiness.fixture";

// These fixtures exercise projection, not contract approval validation. The existing
// service/semantic-adapter suites continue to cover real approval contracts.
vi.mock("./platform-vnext-semantic-adapter", async (importOriginal) => ({
  ...await importOriginal<typeof import("./platform-vnext-semantic-adapter")>(),
  parseVNextSemanticAdapter: (value: unknown) => value,
  vNextAdapterApprovalState: (_contract: unknown, approval: any) => !approval ? "missing" : approval.revokedAt ? "revoked" : approval.contractHash === "invalid" ? "invalid" : "approved",
}));

function serviceFor(cases: ReadinessCase[]) {
  const fixture = readinessFixture(cases);
  return { ...fixture, service: new SiteLaboratoryService(fixture.prisma as never, fixture.factory as never, fixture.queue as never, fixture.registry as never) };
}

describe("Site laboratory independent readiness presentation", () => {
  it.each(READINESS_CASES)("$name", async (value) => {
    const { service } = serviceFor([value]);
    const result = await service.readModel();
    const row = result.sites[0]!;
    expect(row.readiness?.scope).toBe("SITE_FACTS_ONLY");
    expect(row.readiness?.needsAttention).toBe(Boolean(value.expectedConcern));
    expect(result.summary.attentionSiteCount).toBe(Number(Boolean(value.expectedConcern)));
    if (value.expectedConcern) expect(row.readiness?.concerns).toContain(value.expectedConcern);
    if (value.history) {
      expect(row.evidence.count).toBe(value.history === "mixed" ? 2 : 1);
      expect(row.evidence.publicUrl).toBe("https://site-0.example.test/result-0");
      expect(result.summary.historicallyVerifiedSiteCount).toBe(1);
      expect(row.state).toBe(value.factoryStatus === "DEGRADED" ? "NEEDS_ATTENTION" : "VERIFIED_PUBLIC");
    } else expect(row.evidence.count).toBe(0);
    expect(row.adapter.approved).toBe(value.adapter === "APPROVED");
    expect(result.summary.approvedAdapterSiteCount).toBe(Number(value.adapter === "APPROVED"));
    expect(row.readiness).not.toHaveProperty("eligible");
    expect(row.readiness?.concerns.includes("FACTORY_DEGRADED")).toBe(value.factoryStatus === "DEGRADED");
    if (value.missingEvidenceMetadata) expect(row.evidence).toMatchObject({ verifiedAt: null, adapterVersionId: null });
  });

  it("filters attention globally before pagination, retaining legacy buckets and overlapping history", async () => {
    const cases = READINESS_CASES.slice(0, 9);
    const { service } = serviceFor(cases);
    const result = await service.readModel({ state: "ATTENTION", limit: 2, offset: 2 });
    expect(result.pagination).toEqual({ total: 9, limit: 2, offset: 2 });
    expect(result.sites.map((row) => row.siteId)).toEqual(["site-2", "site-3"]);
    expect(result.summary.attentionSiteCount).toBe(9);
    expect(result.summary.needsAttentionCount).toBe(1); // Legacy DEGRADED bucket only.
    expect(result.summary.historicallyVerifiedSiteCount).toBe(7);
  });

  it("preserves canonical evidence predicates and exposes selected-row rather than aggregate provenance", async () => {
    const { service, queries } = serviceFor([{ name: "mixed", history: "mixed", adapter: "APPROVED" }]);
    const result = await service.readModel();
    expect(result.sites[0]?.evidence).toMatchObject({ autonomous: true, humanAssisted: true, operatorInterventions: 1, attemptId: "history-0-0", adapterVersionId: "historical-version-0-0" });
    expect(result.sites[0]?.adapter.adapterVersionId).toBe("current-version-0");
    expect(result.summary).toMatchObject({ adapterReadyCount: 0, approvedAdapterSiteCount: 1, autonomousVerifiedPublicCount: 1, humanAssistedVerifiedPublicCount: 1 });
    const verifiedReads = queries.filter((query) => query.model === "attempt" && !query.input.distinct);
    for (const query of verifiedReads) expect(query.input.where).toMatchObject({ verifiedPublic: true, placementEvidenceId: { not: null }, conveyor: { projectRunId: { not: null } }, placementEvidence: { verificationStatus: "verified", sourceLane: "VNEXT" } });
  });

  it("does not turn a partial factory page into a smaller inventory total", async () => {
    const { service } = serviceFor([{ name: "missing projection", omitFactoryItem: true }]);
    const result = await service.readModel();
    expect(result.sites).toEqual([]);
    expect(result.pagination.total).toBe(1);
    expect(result.summary.totalSites).toBe(1);
  });

  it("retains read-input validation and rejects upstream read errors rather than inventing an empty result", async () => {
    const { service, prisma } = serviceFor([]);
    await expect(service.readModel({ limit: 101 })).rejects.toThrow("SITE_LABORATORY_LIMIT_INVALID");
    await expect(service.readModel({ state: "ELIGIBLE" })).rejects.toThrow("SITE_LABORATORY_STATE_INVALID");
    prisma.site.findMany = async () => { throw new Error("synthetic read failure"); };
    await expect(service.readModel()).rejects.toThrow("synthetic read failure");
  });
});
