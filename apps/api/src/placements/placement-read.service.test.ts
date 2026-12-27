import { describe, expect, it, vi } from "vitest";
import { PlacementReadService } from "./placement-read.service";

describe("PlacementReadService", () => {
  it("merges legacy placements with canonical evidence without reading VNext projections", async () => {
    const prisma = {
      placement: { findMany: vi.fn(async () => [
        legacyPlacement(),
        {
          ...legacyPlacement(),
          id: "projection-1",
          jobId: "projection-job-1",
          sourceLane: "VNEXT",
          publicLinkReason: "canonical_evidence:evidence-1",
          job: { ...legacyPlacement().job, id: "projection-job-1" },
        },
      ]) },
      placementEvidence: { findMany: vi.fn(async () => [canonicalEvidence()]) },
    };
    const service = new PlacementReadService(prisma as never);

    await expect(service.list("project-1")).resolves.toEqual([
      expect.objectContaining({ id: "canonical:evidence-1", canonicalEvidenceId: "evidence-1", sourceLane: "VNEXT" }),
      expect.objectContaining({ id: "placement-legacy", canonicalEvidenceId: null, sourceLane: "LEGACY" }),
    ]);
    expect(prisma.placement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "succeeded", projectId: "project-1" },
    }));
  });

  it("reads historical agent anonymous evidence canonically and keeps unsupported projections as fallback", async () => {
    const projection = {
      ...legacyPlacement(),
      id: "projection-agent",
      sourceLane: "VNEXT",
      publicLinkReason: "canonical_evidence:unsupported-evidence",
    };
    const prisma = {
      placement: { findMany: vi.fn(async () => [projection]) },
      placementEvidence: { findMany: vi.fn(async () => [canonicalEvidence({
        id: "agent-evidence",
        verificationSource: "agent_anonymous_public_verifier",
      })]) },
    };
    const service = new PlacementReadService(prisma as never);

    await expect(service.list()).resolves.toEqual([
      expect.objectContaining({ id: "canonical:agent-evidence", canonicalEvidenceId: "agent-evidence" }),
      expect.objectContaining({ id: "projection-agent", canonicalEvidenceId: null }),
    ]);
    expect(prisma.placementEvidence.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        verificationSource: { in: ["vnext_anonymous_browser", "agent_anonymous_public_verifier"] },
      }),
    }));
  });

  it("counts only exact evidence accepted by each project policy", async () => {
    const prisma = {
      placement: { findMany: vi.fn(async () => []) },
      placementEvidence: {
        findMany: vi.fn(async (args: { where: { publicLinkClass: { in: string[] } } }) =>
          args.where.publicLinkClass.in.includes("public_nofollow")
            ? [canonicalEvidence({ publicLinkClass: "public_nofollow" })]
            : []),
      },
    };
    const service = new PlacementReadService(prisma as never);

    const strictCounts = await service.acceptedCounts([{ id: "project-1", placementPolicy: "strict_only" }]);
    const placementOnlyCounts = await service.acceptedCounts([{ id: "project-1", placementPolicy: "allow_placement_only" }]);

    expect(strictCounts.get("project-1") ?? 0).toBe(0);
    expect(placementOnlyCounts.get("project-1")).toBe(1);
  });

  it("never counts internal harness evidence toward business project quota", async () => {
    const internal = {
      id: "fixture-site",
      status: "active",
      domain: "fixture.harness.example.test",
      url: "https://fixture.harness.example.test/",
      notes: null,
      permissionSource: "internal_fixture",
    };
    const canonical = canonicalEvidence();
    canonical.placementConveyorAttempts[0]!.site = internal;
    const persisted = {
      ...legacyPlacement(),
      siteId: internal.id,
      site: internal,
      job: { ...legacyPlacement().job, siteId: internal.id },
    };
    const prisma = {
      placement: { findMany: vi.fn(async () => [persisted]) },
      placementEvidence: { findMany: vi.fn(async () => [canonical]) },
    };
    const service = new PlacementReadService(prisma as never);

    const counts = await service.acceptedCounts([{ id: "project-1", placementPolicy: "allow_placement_only" }]);

    expect(counts.get("project-1") ?? 0).toBe(0);
  });

  it("counts an accepted standalone VNext projection when no canonical conveyor evidence exists", async () => {
    const fallback = {
      ...legacyPlacement(),
      sourceLane: "VNEXT",
      publicLinkReason: "canonical_evidence:standalone-evidence",
    };
    const prisma = {
      placement: { findMany: vi.fn(async () => [fallback]) },
      placementEvidence: { findMany: vi.fn(async () => []) },
    };
    const service = new PlacementReadService(prisma as never);

    const counts = await service.acceptedCounts([{ id: "project-1", placementPolicy: "strict_only" }]);

    expect(counts.get("project-1")).toBe(1);
  });

  it("deduplicates a VNext projection from its canonical evidence and rejects malformed legacy ownership", async () => {
    const canonicalProjection = {
      ...legacyPlacement(),
      sourceLane: "VNEXT",
      publicLinkReason: "canonical_evidence:evidence-1",
    };
    const malformedLegacy = {
      ...legacyPlacement(),
      id: "malformed",
      siteId: "site-other",
    };
    const prisma = {
      placement: { findMany: vi.fn(async () => [canonicalProjection, malformedLegacy]) },
      placementEvidence: { findMany: vi.fn(async () => [canonicalEvidence()]) },
    };
    const service = new PlacementReadService(prisma as never);

    const counts = await service.acceptedCounts([{ id: "project-1", placementPolicy: "strict_only" }]);

    expect(counts.get("project-1")).toBe(1);
  });

  it("keeps pre-classification canonical history non-routable and non-countable", async () => {
    const evidence = canonicalEvidence({ publicLinkClass: null, matchedAssertions: {} });
    const prisma = {
      placement: { findMany: vi.fn(async () => []) },
      placementEvidence: {
        findMany: vi.fn(async (args: { select?: unknown }) => args.select ? [] : [evidence]),
      },
    };
    const service = new PlacementReadService(prisma as never);

    await expect(service.list("project-1")).resolves.toEqual([]);
    const counts = await service.acceptedCounts([{ id: "project-1", placementPolicy: "strict_only" }]);
    expect(counts.get("project-1") ?? 0).toBe(0);
  });

  it("combines legacy job states with project-owned canonical attempt states", async () => {
    const prisma = {
      job: { groupBy: vi.fn(async () => [
        { status: "succeeded", _count: { _all: 2 } },
        { status: "dead_letter", _count: { _all: 1 } },
      ]) },
      $queryRaw: vi.fn(async (_query: unknown) => [
        { status: "PENDING", outcome: null, conveyorStatus: "RUNNING", count: 1n },
        { status: "TERMINAL", outcome: "VERIFIED_PUBLIC", conveyorStatus: "COMPLETED", count: 1n },
        { status: "TERMINAL", outcome: "HUMAN_REQUIRED", conveyorStatus: "COMPLETED", count: 1n },
      ]),
    };
    const service = new PlacementReadService(prisma as never);

    await expect(service.executionSummary()).resolves.toEqual({
      queued: 1,
      running: 0,
      succeeded: 3,
      failed: 0,
      manualReview: 1,
      deadLetter: 1,
    });
    expect(prisma.job.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: [{ sourceLane: { not: "VNEXT" } }, { sourceLane: "VNEXT", projectRunId: null }],
      }),
    }));
    const query = prisma.$queryRaw.mock.calls[0]![0] as { strings: string[] };
    expect(query.strings.join(" ")).toContain("DISTINCT ON");
  });

  it("counts a canonical retry lineage only from its latest attempt", async () => {
    const prisma = {
      job: { groupBy: vi.fn(async () => []) },
      $queryRaw: vi.fn(async (_query: unknown) => [
        { status: "TERMINAL", outcome: "VERIFIED_PUBLIC", conveyorStatus: "COMPLETED", count: 1n },
      ]),
    };
    const service = new PlacementReadService(prisma as never);

    await expect(service.executionSummary()).resolves.toMatchObject({ succeeded: 1, failed: 0, manualReview: 0 });
    const query = prisma.$queryRaw.mock.calls[0]![0] as { strings: string[] };
    expect(query.strings.join(" ")).toContain(
      'ORDER BY attempt."conveyorId", attempt."inputIndex", attempt."attemptNumber" DESC',
    );
  });

  it("reports projection parity by immutable canonical evidence identity", async () => {
    const checkedAt = new Date("2026-08-20T10:00:00.000Z");
    const prisma = {
      placementEvidence: { findMany: vi.fn(async () => [canonicalEvidence({ checkedAt })]) },
      placement: { findMany: vi.fn(async () => [{
        id: "projection-1",
        projectId: "project-1",
        siteId: "site-1",
        placedUrl: "https://site.example/profile",
        publicLinkClass: "strict_dofollow",
        publicLinkVerifiedAt: checkedAt,
        publicLinkReason: "canonical_evidence:evidence-1",
        runId: "platform-run-1",
      }]) },
    };
    const service = new PlacementReadService(prisma as never);

    await expect(service.parity()).resolves.toEqual({
      canonical: 1,
      projections: 1,
      matched: 1,
      missingProjection: { count: 0, ids: [], truncated: false },
      orphanProjection: { count: 0, ids: [], truncated: false },
      mismatched: { count: 0, ids: [], truncated: false },
    });
  });

  it("does not truncate complete project failure history", async () => {
    const attempts = Array.from({ length: 101 }, (_, index) => ({
      id: `attempt-${index}`,
      siteId: "site-1",
      stage: "LOGIN",
      outcome: "LOGIN_FAILED",
      blockerCode: "LOGIN_FAILED",
      finishedAt: new Date(),
      updatedAt: new Date(),
      site: site(),
      conveyor: { targetLink: { projectId: "project-1", project: project() } },
    }));
    const findMany = vi.fn(async () => attempts);
    const service = new PlacementReadService({ placementConveyorAttempt: { findMany } } as never);

    await expect(service.canonicalFailures("project-1")).resolves.toHaveLength(101);
    expect(findMany).toHaveBeenCalledWith(expect.not.objectContaining({ take: expect.anything() }));
  });

  it("keeps a typed cause and next action for canonical manual review", async () => {
    const service = new PlacementReadService({ placementConveyorAttempt: { findMany: vi.fn(async () => [{
      id: "attempt-1", siteId: "site-1", stage: "RECONCILING", outcome: "HUMAN_REQUIRED",
      blockerCode: "mutation-reconciliation-recovery-exhausted", blockerDetail: { diagnosticRef: "safe-ref" },
      finishedAt: new Date(), updatedAt: new Date(), site: site(),
      conveyor: { targetLink: { projectId: "project-1", project: project() } },
    }]) } } as never);

    await expect(service.canonicalFailures("project-1")).resolves.toEqual([
      expect.objectContaining({
        diagnosticClass: "mutation-reconciliation-recovery-exhausted",
        recoveryAction: "OPERATOR_REQUIRED",
        failure: expect.objectContaining({ category: "MUTATION_RECONCILIATION", reasonCode: "mutation-reconciliation-recovery-exhausted" }),
      }),
    ]);
  });
});

function canonicalEvidence(overrides: Record<string, unknown> = {}) {
  const checkedAt = (overrides.checkedAt as Date | undefined) ?? new Date("2026-08-20T10:00:00.000Z");
  return {
    id: "evidence-1",
    runId: "platform-run-1",
    publicUrl: "https://site.example/profile",
    publicLinkClass: "strict_dofollow",
    checkedAt,
    createdAt: checkedAt,
    placementConveyorAttempts: [{
      id: "attempt-1",
      status: "TERMINAL",
      verifiedPublic: true,
      site: site(),
      conveyor: {
        targetLink: {
          id: "target-1",
          projectId: "project-1",
          url: "https://target.example/",
          anchor: "Anchor",
          linkFormat: "anchor_text",
          project: project(),
        },
      },
    }],
    ...overrides,
  };
}

function legacyPlacement() {
  const placedAt = new Date("2026-08-20T09:00:00.000Z");
  return {
    id: "placement-legacy",
    projectId: "project-1",
    siteId: "site-1",
    jobId: "job-1",
    status: "succeeded",
    sourceLane: "LEGACY",
    placedAt,
    createdAt: placedAt,
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "anonymous_public_exact_target",
    publicLinkVerifiedAt: placedAt,
    project: project(),
    site: site(),
    job: {
      id: "job-1",
      siteId: "site-1",
      projectId: "project-1",
      status: "succeeded",
      purpose: "production_placement",
      targetLink: null,
    },
  };
}

function project() {
  return { id: "project-1", number: "P-1", targetUrl: "https://target.example/", requiredLinks: 1, placementPolicy: "strict_only" };
}

function site() {
  return { id: "site-1", status: "active", domain: "site.example", url: "https://site.example/", notes: null, permissionSource: "owner" };
}
