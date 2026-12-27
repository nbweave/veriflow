import { ConflictException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { SiteOwnershipChallengeService } from "./site-ownership-challenge.service";
import { hashOwnershipValue, ownershipProofPayload } from "./site-ownership-verification";

describe("SiteOwnershipChallengeService", () => {
  it("creates an idempotent batch with exact-host DNS and HTTPS instructions", async () => {
    const tx = {
      siteOwnershipVerificationBatch: {
        create: vi.fn(async ({ data }: { data: Record<string, any> }) => ({
          id: "batch-1",
          source: data.source,
          requestDigest: data.requestDigest,
          entryCount: data.entryCount,
          expiresAt: data.expiresAt,
          createdAt: new Date(),
          challenges: data.challenges.create.map((item: Record<string, unknown>) => ({
            ...item,
            status: "pending",
            verifiedAt: null,
            proofValidUntil: null,
            verifiedMethod: null,
            lastFailureCode: null,
            consumedAt: null
          }))
        }))
      },
      auditEvent: { create: vi.fn() }
    };
    const prisma = {
      siteOwnershipVerificationBatch: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (value: typeof tx) => unknown) => callback(tx))
    };
    const audit = { markWritten: vi.fn() };
    const service = new SiteOwnershipChallengeService(prisma as never, audit as never);

    const result = await service.issue({
      schemaVersion: 1,
      source: "managed portfolio",
      confirmAuthority: true,
      entries: [{ url: "https://www.example.org/admin" }]
    }, "ownership-batch-0001", "admin-1");

    expect(result).toMatchObject({ id: "batch-1", entryCount: 1, replayed: false });
    expect(result.challenges[0]).toMatchObject({ exactHost: "www.example.org", siteDomain: "example.org", status: "pending" });
    expect(result.challenges[0].dns.name).toBe("_veriflow-verification.www.example.org");
    expect(result.challenges[0].http.url).toContain(`/veriflow-site-verification/${result.challenges[0].id}.txt`);
    expect(tx.siteOwnershipVerificationBatch.create).toHaveBeenCalledOnce();
    expect(audit.markWritten).toHaveBeenCalledOnce();
  });

  it("rejects reuse of an idempotency key with a different digest", async () => {
    const prisma = {
      siteOwnershipVerificationBatch: {
        findUnique: vi.fn().mockResolvedValue({ requestDigest: "different", challenges: [] })
      }
    };
    const service = new SiteOwnershipChallengeService(prisma as never, { markWritten: vi.fn() } as never);
    await expect(service.issue({
      schemaVersion: 1,
      source: "portfolio",
      confirmAuthority: true,
      entries: [{ url: "https://example.org" }]
    }, "ownership-batch-0001", "admin-1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("verifies a claimed proof without creating or mutating any Site", async () => {
    const id = "challenge-12345678";
    const scope = ["automation:execute", "content:publish"];
    const payload = ownershipProofPayload({ id, scope, publicNonce: "nonce-1234567890" });
    const challenge = {
      id,
      batchId: "batch-1",
      hostAscii: "www.example.org",
      siteDomain: "example.org",
      scope,
      publicNonce: "nonce-1234567890",
      expectedValueHash: hashOwnershipValue(payload),
      status: "pending",
      expiresAt: new Date(Date.now() + 60_000),
      attemptCount: 0,
      createdAt: new Date()
    };
    const updateMany = vi.fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const prisma = {
      siteOwnershipVerificationBatch: { findUnique: vi.fn().mockResolvedValue({ id: "batch-1" }) },
      siteOwnershipChallenge: {
        updateMany,
        findMany: vi.fn().mockResolvedValue([challenge]),
        groupBy: vi.fn().mockResolvedValue([{ status: "verified", _count: { _all: 1 } }])
      },
      auditEvent: { create: vi.fn() },
      $transaction: vi.fn().mockResolvedValue([{ count: 0 }, { count: 0 }])
    };
    const service = new SiteOwnershipChallengeService(prisma as never, { markWritten: vi.fn() } as never);

    const result = await service.verifyBatch("batch-1", {}, "admin-1", {
      resolveTxtRecords: vi.fn().mockResolvedValue([[payload]])
    });

    expect(result).toMatchObject({ checked: 1, counts: { verified: 1 } });
    expect(result.challenges[0]).toMatchObject({ status: "verified", method: "dns_txt" });
    expect(prisma).not.toHaveProperty("site");
  });
});
