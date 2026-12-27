import { BadRequestException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ManagedCmsRuntimeService } from "./managed-cms-runtime.service";

describe("ManagedCmsRuntimeService publication canary batches", () => {
  it("previews up to 500 credentials without queueing external writes", async () => {
    const prisma = prismaMock([
      credentialFixture(),
      credentialFixture({
        id: "credential-2",
        siteId: "site-2",
        site: siteFixture({ id: "site-2", domain: "blocked.example", executorType: "playwright" })
      })
    ]);
    const queue = { addPlacementJob: vi.fn() };
    const service = createService(prisma, queue);
    const queueOne = vi.spyOn(service, "queuePublicationCanary");

    const result = await service.queuePublicationCanaryBatch({
      targetUrl: "https://target.example/page",
      limit: 500,
      waveSize: 10
    }, "admin-1");

    expect(result).toMatchObject({
      mode: "dry-run",
      selected: 2,
      ready: 1,
      blocked: 1,
      queueableNow: 1,
      remainingReady: 1
    });
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ credentialId: "credential-1", status: "ready" }),
      expect.objectContaining({ credentialId: "credential-2", status: "blocked", reason: "site_executor_not_cms_api" })
    ]));
    expect(queueOne).not.toHaveBeenCalled();
    expect(queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("retires the non-persistent apply path in favor of persistent CMS canary runs", async () => {
    const credentials = Array.from({ length: 12 }, (_, index) => credentialFixture({
      id: `credential-${index + 1}`,
      siteId: `site-${index + 1}`,
      site: siteFixture({ id: `site-${index + 1}`, domain: `site-${index + 1}.example` })
    }));
    const service = createService(prismaMock(credentials), { addPlacementJob: vi.fn() });
    const queueOne = vi.spyOn(service, "queuePublicationCanary").mockImplementation(async (siteId, credentialId) => ({
      job: { id: `job-${credentialId}` },
      scenario: { id: `scenario-${siteId}` }
    } as never));

    await expect(service.queuePublicationCanaryBatch({
      dryRun: false,
      confirmExternalWrite: true,
      targetUrl: "https://target.example/page",
      waveSize: 10,
      concurrency: 3
    }, "admin-1")).rejects.toThrow("POST /sites/cms-canary-runs");

    expect(queueOne).not.toHaveBeenCalled();
  });

  it("requires an explicit write confirmation for apply mode", async () => {
    const service = createService(prismaMock([]), { addPlacementJob: vi.fn() });

    await expect(service.queuePublicationCanaryBatch({
      dryRun: false,
      targetUrl: "https://target.example/page"
    }, "admin-1")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("skips sites that already completed activation instead of canarying them again", async () => {
    const service = createService(prismaMock([credentialFixture({
      site: siteFixture({ status: "active", automationAllowed: true, publicLinkClass: "strict_dofollow" })
    })]), { addPlacementJob: vi.fn() });

    const result = await service.queuePublicationCanaryBatch({
      targetUrl: "https://target.example/page"
    }, "admin-1");

    expect(result).toMatchObject({ ready: 0, blocked: 1 });
    expect(result.results).toEqual([
      expect.objectContaining({ status: "blocked", reason: "site_already_runnable" })
    ]);
  });

  it("does not let 500 already-runnable rows starve later ready credentials", async () => {
    const blocked = Array.from({ length: 500 }, (_, index) => credentialFixture({
      id: `active-credential-${index}`,
      siteId: `active-site-${index}`,
      site: siteFixture({
        id: `active-site-${index}`,
        status: "active",
        automationAllowed: true,
        publicLinkClass: "public_nofollow"
      })
    }));
    const laterReady = Array.from({ length: 20 }, (_, index) => credentialFixture({
      id: `ready-credential-${index}`,
      siteId: `ready-site-${index}`,
      site: siteFixture({ id: `ready-site-${index}`, domain: `ready-${index}.example` })
    }));
    const service = createService(prismaMock([...blocked, ...laterReady]), { addPlacementJob: vi.fn() });

    const result = await service.queuePublicationCanaryBatch({
      targetUrl: "https://target.example/page",
      limit: 500,
      waveSize: 10
    }, "admin-1");

    expect(result).toMatchObject({ selected: 520, ready: 20, readyTotal: 20, blocked: 500, queueableNow: 10 });
  });
});

function createService(prisma: ReturnType<typeof prismaMock>, queue: { addPlacementJob: ReturnType<typeof vi.fn> }) {
  return new ManagedCmsRuntimeService(
    prisma as never,
    queue as never,
    { write: vi.fn() } as never,
    { get: vi.fn() } as never
  );
}

function prismaMock(credentials: unknown[]) {
  return {
    sitePublishingCredential: { findMany: vi.fn().mockResolvedValue(credentials) }
  };
}

function credentialFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "credential-1",
    siteId: "site-1",
    cmsFamily: "wordpress",
    authMethod: "application_password",
    status: "verified",
    lastProbeStatus: "verified",
    lastProbedAt: new Date(),
    createdAt: new Date(),
    site: siteFixture(),
    ...overrides
  };
}

function siteFixture(overrides: Record<string, unknown> = {}) {
  const siteId = typeof overrides.id === "string" ? overrides.id : "site-1";
  return {
    id: siteId,
    domain: "ready.example",
    executorType: "cms_api",
    status: "candidate",
    automationAllowed: false,
    publicLinkClass: null,
    permissionSource: "written-permission: agreement 500",
    permissionEvidence: [{
      id: "evidence-1",
      siteId,
      scope: ["content:publish", "automation:execute"],
      revokedAt: null,
      validUntil: null
    }],
    scenarios: [],
    jobs: [],
    ...overrides
  };
}
