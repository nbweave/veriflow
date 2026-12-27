import { ProjectStatus, ResourceLeaseStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { Sprint500PlacementService } from "./sprint500-placement.service";

describe("Sprint500PlacementService read-only proxy admission", () => {
  it("rejects retired authenticated placement proxy reservations before touching Prisma", async () => {
    const service = new Sprint500PlacementService({} as never);

    await expect(service.reserveActiveProxies({
      limit: 1,
      candidateCount: 1,
      concurrency: 1,
      purpose: "authenticated_placement" as never
    })).rejects.toThrow("SPRINT500_PLACEMENT_MUTATION_RETIRED");
  });

  it("expires both read-only and legacy placement leases before reserving proxies", async () => {
    const updateMany = vi.fn(async () => ({ count: 2 }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      resourceLease: {
        updateMany,
        findMany: vi.fn(async () => [])
      },
      project: sprint500ProjectModel(),
      proxyEndpoint: { findMany: vi.fn(async () => []) }
    };
    const service = new Sprint500PlacementService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never);

    await expect(service.reserveActiveProxies({
      limit: 1,
      candidateCount: 1,
      concurrency: 1,
      purpose: "placement_scan"
    })).resolves.toEqual([]);

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: ResourceLeaseStatus.active,
        reason: { in: ["sprint500_placement_scan", "sprint500_placement_batch"] }
      })
    }));
  });

  it("does not reserve resources when the retired system project is stopped", async () => {
    const updateMany = vi.fn();
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(ProjectStatus.stopped),
      resourceLease: { updateMany },
    };
    const service = new Sprint500PlacementService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never);

    await expect(service.reserveActiveProxies({
      limit: 1,
      candidateCount: 1,
      concurrency: 1,
      purpose: "placement_scan"
    })).rejects.toThrow("SPRINT500_PROJECT_NOT_RUNNING");
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("Sprint500PlacementService target-link ordering", () => {
  it("serializes first-target creation and aligns the canonical project URL", async () => {
    const calls: string[] = [];
    let projectRead = 0;
    let lockCount = 0;
    const projectUpdate = vi.fn(async () => ({ id: "project-1" }));
    const projectFindUnique = vi.fn(async () => {
      projectRead += 1;
      calls.push(projectRead === 1 ? "find-project" : "read-locked-project");
      return projectRead === 1
        ? { id: "project-1" }
        : { id: "project-1", targetUrl: "https://target.example/original", status: ProjectStatus.stopped };
    });
    const targetLinkFindFirst = vi.fn(async (input) => {
      if (input.select?.id) {
        calls.push("find-existing");
        return null;
      }
      calls.push("find-last");
      return null;
    });
    const targetLinkCreate = vi.fn(async (input) => {
      calls.push("create-target");
      return { id: "target-2", ...input.data };
    });
    const tx = {
      $executeRaw: vi.fn(async () => {
        lockCount += 1;
        calls.push(lockCount === 1 ? "lock-project-number" : "lock-project");
        return 1;
      }),
      siteIntakeCandidate: {
        findUnique: vi.fn(async () => ({
          id: "candidate-1",
          siteId: "site-1",
          domain: "example.test",
          url: "https://example.test",
          status: "testing",
          testStatus: "not_started",
          analysis: {},
          site: { id: "site-1", domain: "example.test", url: "https://example.test", status: "active" }
        })),
        update: vi.fn(async () => ({ id: "candidate-1" }))
      },
      project: { findUnique: projectFindUnique, create: vi.fn(), update: projectUpdate },
      targetLink: { findFirst: targetLinkFindFirst, create: targetLinkCreate },
      site: { update: vi.fn(async () => ({ id: "site-1" })) },
      siteStatusHistory: { create: vi.fn() },
      job: {
        findFirst: vi.fn(async () => ({ id: "job-1" })),
        update: vi.fn(async () => ({ id: "job-1" }))
      },
      placement: { findFirst: vi.fn(), create: vi.fn() },
      errorRecord: { create: vi.fn(async () => ({ id: "error-1" })) }
    };
    const service = new Sprint500PlacementService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never);

    await expect(service.persistPlacementResult({
      candidate: { id: "candidate-1" },
      payload: { targetUrl: "https://target.example/two", shortDescription: "Second target" },
      result: { error: "synthetic failure" },
      placementStatus: "placement_failed_other",
      proxyDisposition: "not_assigned"
    })).resolves.toMatchObject({ ok: true, projectId: "project-1", jobId: "job-1" });

    expect(calls).toEqual([
      "lock-project-number",
      "find-project",
      "lock-project",
      "read-locked-project",
      "find-existing",
      "find-last",
      "create-target"
    ]);
    expect(projectUpdate).toHaveBeenCalledWith({
      where: { id: "project-1" },
      data: { targetUrl: "https://target.example/two" }
    });
    expect(targetLinkCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ projectId: "project-1", position: 0, url: "https://target.example/two" })
    }));
  });
});

function sprint500ProjectModel(status: ProjectStatus = ProjectStatus.running) {
  return {
    findUnique: vi.fn(async ({ where }: { where: { number?: string; id?: string } }) => where.number
      ? { id: "project-1" }
      : { id: "project-1", targetUrl: "https://target.example/original", status }),
    create: vi.fn()
  };
}
