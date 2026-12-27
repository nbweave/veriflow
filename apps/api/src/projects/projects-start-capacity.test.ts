import { describe, expect, it, vi } from "vitest";
import { ProjectsService } from "./projects.service";

describe("ProjectsService safe start capacity boundary", () => {
  it("does not turn an unbounded 500-site request into live work", async () => {
    const sites = Array.from({ length: 500 }, (_, index) => runnableSite(index));
    const project = {
      id: "project-500",
      number: "CAPACITY-500",
      status: "draft",
      placementPolicy: "allow_placement_only",
      placementWorkflow: "direct",
      requiredLinks: 500,
      priority: 0,
      targetLinks: [{ id: "target-1", url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url" }],
      stopLists: [],
      jobs: []
    };
    const run = {
      id: "run-1",
      projectId: project.id,
      sequence: 1,
      status: "queued",
      executionOwner: "vnext",
      executionAdmittedAt: null,
      startedById: null,
      startedAt: new Date("2026-07-21T00:00:00.000Z"),
      pausedAt: null,
      stoppedAt: null,
      completedAt: null,
      createdAt: new Date("2026-07-21T00:00:00.000Z"),
      updatedAt: new Date("2026-07-21T00:00:00.000Z")
    };
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: {
        findUnique: vi.fn(async () => project),
        update: vi.fn(async () => project),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      projectRun: {
        findFirst: vi.fn(async () => null),
        findUnique: vi.fn(async () => run),
        create: vi.fn(async () => run),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...run, ...data }))
      },
      projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 500 })) },
      placementConveyor: { updateMany: vi.fn(async () => ({ count: 500 })) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      emailAccount: { update: vi.fn() }
    };
    const transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(tx));
    const prisma = {
      project: {
        findUnique: vi.fn(async () => project),
        update: vi.fn(async () => project)
      },
      site: { findMany: vi.fn(async () => sites) },
      placementConveyor: { findMany: vi.fn(async () => []) },
      placementConveyorAttempt: { findMany: vi.fn(async () => []) },
      $transaction: transaction
    };
    const submit = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({
      id: `conveyor-${ownership.slot}`,
      projectRunId: ownership.projectRunId,
      projectRunSlot: ownership.slot,
      status: "ADMISSION_PENDING",
    }));
    const scheduleProjectRun = vi.fn(async () => 500);
    const service = new ProjectsService(
      prisma as never,
      { write: vi.fn(async () => undefined) } as never,
      {} as never,
      {} as never,
      undefined,
      { submitProject: submit, scheduleProjectRun } as never,
      { list: vi.fn(async () => []) } as never,
    );

    await expect(service.start(project.id))
      .rejects.toThrow("Canonical adapter resolver is unavailable");

    expect(transaction).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(scheduleProjectRun).not.toHaveBeenCalled();
  });

  it("does not restart a historical pool when no approved exact route can be resolved", async () => {
    const sites = [runnableSite(0), runnableSite(2), runnableSite(4), runnableSite(6)];
    const project = {
      id: "project-strict",
      number: "STRICT-RESTART",
      status: "insufficient_sites",
      placementPolicy: "strict_only",
      placementWorkflow: "direct",
      requiredLinks: 1,
      priority: 0,
      targetLinks: [{ id: "target-1", url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url" }],
      stopLists: [],
      jobs: [{
        id: "legacy-nofollow",
        sourceLane: "INCUMBENT",
        siteId: "site-2",
        targetLinkId: "target-1",
        status: "succeeded",
        startedAt: new Date(),
        site: { id: "site-2", domain: "site-002.example", url: "https://site-002.example/" },
        placement: {
          status: "succeeded",
          publicLinkClass: "public_nofollow",
          publicLinkReason: "canonical_evidence:legacy-evidence",
          publicLinkVerifiedAt: new Date(),
        },
      }, {
        id: "pre-migration-vnext-nofollow",
        sourceLane: "VNEXT",
        projectRunId: null,
        siteId: "site-4",
        targetLinkId: "target-1",
        status: "succeeded",
        startedAt: new Date(),
        site: { id: "site-4", domain: "site-004.example", url: "https://site-004.example/" },
        placement: {
          status: "succeeded",
          publicLinkClass: "public_nofollow",
          publicLinkReason: "canonical_evidence:pre-migration-vnext-evidence",
          publicLinkVerifiedAt: new Date(),
        },
      }],
    };
    const oldRun = {
      id: "run-old", projectId: project.id, sequence: 1, status: "insufficient_sites",
      executionOwner: "vnext", executionAdmittedAt: new Date(), completedAt: null,
    };
    const run = {
      ...oldRun, id: "run-new", sequence: 2, status: "queued", executionAdmittedAt: null,
    };
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: {
        findUnique: vi.fn(async () => project),
        update: vi.fn(async () => project),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      projectRun: {
        findFirst: vi.fn(async () => oldRun),
        findUnique: vi.fn(async () => run),
        create: vi.fn(async () => run),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...run, ...data })),
      },
      projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 1 })) },
      placementConveyor: { updateMany: vi.fn(async () => ({ count: 1 })) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
    };
    const prisma = {
      project: {
        findUnique: vi.fn(async () => project),
        update: vi.fn(async () => project),
      },
      site: { findMany: vi.fn(async () => sites) },
      placementConveyor: { findMany: vi.fn(async () => [{
        id: "conveyor-old",
        projectRunId: oldRun.id,
        projectRunSlot: 0,
        targetLinkId: "target-1",
        status: "COMPLETED",
        projectRun: { status: "insufficient_sites" },
        attempts: [{
          siteId: "site-0", inputIndex: 0, attemptNumber: 1, status: "TERMINAL",
          outcome: "VERIFIED_PUBLIC", verifiedPublic: true, startedAt: new Date(),
        }],
      }]) },
      placementConveyorAttempt: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
    };
    const submit = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({
      id: `conveyor-${ownership.slot}`,
      projectRunId: ownership.projectRunId,
      projectRunSlot: ownership.slot,
      status: "ADMISSION_PENDING",
    }));
    const service = new ProjectsService(
      prisma as never,
      { write: vi.fn(async () => undefined) } as never,
      {} as never,
      {} as never,
      undefined,
      { submitProject: submit, scheduleProjectRun: vi.fn(async () => 1) } as never,
      { list: vi.fn(async () => []) } as never,
    );

    await expect(service.start(project.id))
      .rejects.toThrow("Canonical adapter resolver is unavailable");
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});

function runnableSite(index: number) {
  const id = `site-${index}`;
  const domain = `site-${String(index).padStart(3, "0")}.example`;
  const scenarioId = `scenario-${index}`;
  const sourceJobId = `source-${index}`;
  const verifiedAt = new Date("2026-07-17T00:00:00.000Z");
  const strict = index % 2 === 0;
  const publicLinkClass = strict ? "strict_dofollow" : "public_nofollow";
  const publicLinkReason = strict ? "verified strict public link" : "verified public nofollow link";
  return {
    id,
    url: `https://${domain}/`,
    domain,
    status: strict ? "active" : "placement_only",
    notes: null,
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: false,
    requiresProxy: false,
    automationAllowed: true,
    permissionSource: `written-permission: capacity fixture ${index}`,
    permissionEvidence: [{
      id: `evidence-${index}`,
      siteId: id,
      scope: ["content:publish", "automation:execute"],
      revokedAt: null,
      validUntil: null
    }],
    accountCredentials: index === 0 ? [{
      id: "credential-0",
      status: "confirmed",
      confirmedAt: verifiedAt,
      secretRef: "opaque-site-secret",
      emailAccount: { status: "used", secretRef: "opaque-mail-secret" },
    }] : [],
    loginEntrypointEvidence: index === 0 ? [{
      targetUrl: `https://${domain}/login`,
      evidenceHash: "a".repeat(64),
    }] : [],
    publishingCredentials: [],
    publicLinkClass,
    publicLinkReason,
    publicLinkVerifiedAt: verifiedAt,
    publicLinkSourceJobId: sourceJobId,
    executorType: "playwright",
    priority: 500 - index,
    disabledUntil: null,
    scenarios: [{
      id: scenarioId,
      status: "active",
      lastSmokeStatus: "succeeded",
      lastSmokeJobId: sourceJobId,
      lastSmokeAt: verifiedAt
    }],
    publicLinkSourceJob: {
      id: sourceJobId,
      siteId: id,
      status: "succeeded",
      selectionReason: `active_scenario:${scenarioId}`,
      placement: {
        jobId: sourceJobId,
        siteId: id,
        placedUrl: `https://${domain}/profile/${index}`,
        status: "succeeded",
        publicLinkClass,
        publicLinkReason,
        publicLinkVerifiedAt: verifiedAt
      }
    }
  };
}
