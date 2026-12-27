import { BadRequestException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { Sprint500OperatorService } from "./sprint500-operator.service";

describe("Sprint500OperatorService", () => {
  it("queues read-only scan batches with normalized domains and scan concurrency", async () => {
    const addSprint500BatchJob = vi.fn(async (_data, jobId) => ({ id: jobId }));
    const prisma = prismaFixture([
      scanCandidate("candidate-1", "example.com"),
      scanCandidate("candidate-2", "forum.example.org")
    ]);
    const service = new Sprint500OperatorService({ addSprint500BatchJob } as never, prisma.client);

    const result = await service.queueScanBatch(
      { domains: ["https://www.Example.com/signup", "example.com", "forum.example.org"] },
      "operator-scan-key-1",
      "user-1"
    );

    expect(result).toMatchObject({
      accepted: true,
      kind: "scan",
      domains: ["example.com", "forum.example.org"],
      batchSize: 2,
      concurrency: 5
    });
    expect(addSprint500BatchJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "scan",
        domains: ["example.com", "forum.example.org"],
        batchSize: 2,
        concurrency: 5,
        forceSelected: true,
        retryTechnicalOnly: false,
        requestedByUserId: "user-1",
        source: "operator_ui"
      }),
      expect.stringMatching(/^sprint500:scan:[a-f0-9]{64}$/)
    );
    expect(prisma.update).toHaveBeenCalledTimes(2);
    expect(prisma.update).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        analysis: expect.objectContaining({
          sprint500RegistrationMapBackfill: expect.objectContaining({
            status: "queued",
            batchId: expect.stringMatching(/^sprint500:scan:/)
          })
        })
      }
    }));
  });

  it("does not expose legacy registration or placement mutation queue methods", () => {
    const service = new Sprint500OperatorService(
      { addSprint500BatchJob: vi.fn() } as never,
      prismaFixture().client
    );

    expect("queueRegistrationBatch" in service).toBe(false);
    expect("queuePlacementBatch" in service).toBe(false);
  });

  it("deep-scans explicitly selected candidates even when an older shallow pass recorded a blocker", async () => {
    const addSprint500BatchJob = vi.fn(async (_data, jobId) => ({ id: jobId }));
    const prisma = prismaFixture([
      scanCandidate("candidate-1", "blocked.example", {
        capabilities: { botChallengeDetected: true },
        sprint500AutoDefer: { status: "deferred" }
      })
    ]);
    const service = new Sprint500OperatorService({ addSprint500BatchJob } as never, prisma.client);

    const result = await service.queueScanBatch(
      { domains: ["blocked.example"] },
      "deep-scan-blocked-candidate",
      "user-1"
    );

    expect(result.domains).toEqual(["blocked.example"]);
    expect(addSprint500BatchJob).toHaveBeenCalledOnce();
  });

  it("queues read-only placement scans and records an isolated queued state", async () => {
    const addSprint500BatchJob = vi.fn(async (_data, jobId) => ({ id: jobId }));
    const prisma = prismaFixture([
      scanCandidate("candidate-1", "directory.example", {
        sprint500RegistrationMapBackfill: { status: "deferred", reason: "no_registration_form" }
      })
    ]);
    const service = new Sprint500OperatorService({ addSprint500BatchJob } as never, prisma.client);

    const result = await service.queuePlacementScanBatch(
      { domains: ["directory.example"] },
      "placement-scan-key-1",
      "user-1"
    );

    expect(result).toMatchObject({
      kind: "placement_scan",
      domains: ["directory.example"],
      batchSize: 1,
      concurrency: 5
    });
    expect(addSprint500BatchJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "placement_scan",
        forceSelected: true,
        proxyLimit: 2,
        requestedByUserId: "user-1"
      }),
      expect.stringMatching(/^sprint500:placement_scan:[a-f0-9]{64}$/)
    );
    expect(prisma.update).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        analysis: expect.objectContaining({
          sprint500RegistrationMapBackfill: expect.objectContaining({ status: "deferred" }),
          sprint500PlacementOpportunityScan: expect.objectContaining({
            status: "queued",
            source: "sprint500_bulk_readonly_placement_scan"
          })
        })
      }
    }));
    expect(prisma.update.mock.invocationCallOrder[0])
      .toBeLessThan(addSprint500BatchJob.mock.invocationCallOrder[0]!);
  });

  it("rejects empty domain batches", async () => {
    const service = new Sprint500OperatorService({ addSprint500BatchJob: vi.fn() } as never, prismaFixture().client);
    await expect(service.queueScanBatch({ domains: ["not-a-domain"] }, "operator-key-1")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("rejects oversized batches instead of silently truncating worker input", async () => {
    const addSprint500BatchJob = vi.fn();
    const service = new Sprint500OperatorService({ addSprint500BatchJob } as never, prismaFixture().client);
    const domains = Array.from({ length: 101 }, (_, index) => `site-${index}.example`);

    await expect(service.queueScanBatch({ domains }, "operator-scan-key-1")).rejects.toThrow(
      "domains must contain no more than 100 unique domains"
    );
    expect(addSprint500BatchJob).not.toHaveBeenCalled();
  });

  it("retries only candidates whose last scan failed for a retryable technical reason", async () => {
    const addSprint500BatchJob = vi.fn(async (_data, jobId) => ({ id: jobId }));
    const prisma = prismaFixture([
      scanCandidate("candidate-1", "retry.example", {
        sprint500RegistrationMapBackfill: {
          status: "failed",
          failureKind: "timeout",
          retryable: true
        }
      }),
      scanCandidate("candidate-3", "access-blocked.example", {
        sprint500RegistrationMapBackfill: {
          status: "failed",
          failureKind: "access_blocked",
          retryable: true
        }
      }),
      scanCandidate("candidate-2", "site-error.example", {
        sprint500RegistrationMapBackfill: {
          status: "deferred",
          failureKind: "site",
          retryable: false
        }
      })
    ]);
    const service = new Sprint500OperatorService({ addSprint500BatchJob } as never, prisma.client);

    const result = await service.queueTechnicalScanRetryBatch(
      { domains: ["retry.example", "access-blocked.example", "site-error.example"] },
      "technical-retry-key",
      "user-1"
    );

    expect(result.domains).toEqual(["retry.example", "access-blocked.example"]);
    expect(addSprint500BatchJob).toHaveBeenCalledWith(
      expect.objectContaining({
        domains: ["retry.example", "access-blocked.example"],
        retryTechnicalOnly: true,
        forceSelected: false
      }),
      expect.any(String)
    );
  });
});

function scanCandidate(id: string, domain: string, analysis: Record<string, unknown> = {}) {
  return { id, domain, analysis };
}

function prismaFixture(rows: Array<{ id: string; domain: string; analysis: Record<string, unknown> }> = []) {
  const update = vi.fn(async (input) => input);
  const client = {
    siteIntakeCandidate: {
      findMany: vi.fn(async () => rows),
      update
    },
    $transaction: vi.fn(async (operations) => Promise.all(operations))
  } as never;
  return { client, update };
}
