import { BadRequestException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { AuthorizedSiteOnboardingService } from "./authorized-site-onboarding.service";

const input = {
  schemaVersion: 1,
  source: "signed managed portfolio",
  entries: [{
    url: "https://example.com/",
    evidenceType: "written-permission",
    evidenceReference: "agreement LEGAL-500",
    scope: ["content:publish", "automation:execute"],
    cmsFamily: "wordpress",
    authMethod: "application_password",
    credentialVaultRef: "vault://veriflow/sites/example/wordpress",
    apiBaseUrl: "https://example.com/"
  }]
};

describe("AuthorizedSiteOnboardingService", () => {
  it("returns a read-only plan by default", async () => {
    const prisma = {
      siteOnboardingReceipt: { findUnique: vi.fn().mockResolvedValue(null) },
      site: { findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn()
    };
    const auditContext = { markWritten: vi.fn() };
    const service = new AuthorizedSiteOnboardingService(prisma as never, auditContext as never);

    const result = await service.intake(input, "admin-1");

    expect(result).toMatchObject({
      mode: "dry-run",
      sitesCreated: 1,
      credentialsCreated: 1,
      conflicts: 0,
      safety: {
        siteStatusChanged: false,
        automationAllowedChanged: false,
        capabilityProbeExecuted: false,
        externalMutationCreated: false,
        rawCredentialsAccepted: false
      }
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(auditContext.markWritten).not.toHaveBeenCalled();
  });

  it("creates sites, evidence, credential references and receipt in one serializable transaction", async () => {
    const createdSite = existingSite({ permissionSource: "written-permission: agreement LEGAL-500" });
    const tx = transactionMock();
    tx.site.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([createdSite]);
    const prisma = {
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    };
    const auditContext = { markWritten: vi.fn() };
    const service = new AuthorizedSiteOnboardingService(prisma as never, auditContext as never);

    const result = await service.intake({ ...input, apply: true }, "admin-1");

    expect(result).toMatchObject({ mode: "apply", sitesCreated: 1, credentialsCreated: 1, replayed: false });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "Serializable" }));
    expect(tx.site.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        domain: "example.com",
        status: "candidate",
        automationAllowed: false,
        permissionSource: "written-permission: agreement LEGAL-500"
      })]
    });
    expect(tx.sitePermissionEvidence.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        siteId: "site-1",
        registryDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        scope: ["automation:execute", "content:publish"],
        appliedByUserId: "admin-1"
      })],
      skipDuplicates: true
    });
    expect(tx.sitePublishingCredential.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        siteId: "site-1",
        cmsFamily: "wordpress",
        vaultRef: "vault://veriflow/sites/example/wordpress",
        status: "candidate"
      })],
      skipDuplicates: true
    });
    expect(tx.siteOnboardingReceipt.create).toHaveBeenCalledOnce();
    expect(tx.auditEvent.create).toHaveBeenCalledBefore(tx.siteOnboardingReceipt.create);
    expect(auditContext.markWritten).toHaveBeenCalledOnce();
  });

  it("replays a committed digest without repeating mutations", async () => {
    const tx = transactionMock();
    tx.siteOnboardingReceipt.findUnique.mockResolvedValue({
      digest: "digest",
      summary: { validated: 1, sitesCreated: 1 }
    });
    const prisma = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)) };
    const service = new AuthorizedSiteOnboardingService(prisma as never, { markWritten: vi.fn() } as never);

    const result = await service.intake({ ...input, apply: true }, "admin-1");

    expect(result).toMatchObject({ mode: "apply", replayed: true, receipt: { validated: 1, sitesCreated: 1 } });
    expect(tx.site.findMany).not.toHaveBeenCalled();
    expect(tx.site.createMany).not.toHaveBeenCalled();
    expect(tx.siteOnboardingReceipt.create).not.toHaveBeenCalled();
  });

  it("rolls back the whole batch on protected permission or credential conflicts", async () => {
    const tx = transactionMock();
    tx.site.findMany.mockResolvedValueOnce([existingSite({
      permissionSource: "site-owner-approved: agreement OTHER",
      publishingCredentials: [{
        cmsFamily: "wordpress",
        authMethod: "application_password",
        vaultRef: "vault://veriflow/sites/example/old",
        apiBaseUrl: "https://example.com/",
        status: "verified",
        version: 1
      }]
    })]);
    const prisma = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)) };
    const service = new AuthorizedSiteOnboardingService(prisma as never, { markWritten: vi.fn() } as never);

    await expect(service.intake({ ...input, apply: true }, "admin-1")).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.site.createMany).not.toHaveBeenCalled();
    expect(tx.site.update).not.toHaveBeenCalled();
    expect(tx.sitePermissionEvidence.createMany).not.toHaveBeenCalled();
    expect(tx.siteOnboardingReceipt.create).not.toHaveBeenCalled();
  });

  it("atomically consumes a verified ownership proof in schema v2", async () => {
    const challengeId = "challenge-12345678";
    const tx = transactionMock();
    tx.site.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([existingSite({
      url: "https://www.example.com/",
      permissionSource: `site-owner-approved: owner-verification:${challengeId}:dns_txt`
    })]);
    tx.siteOwnershipChallenge.findMany.mockResolvedValue([{
      id: challengeId,
      hostAscii: "www.example.com",
      siteDomain: "example.com",
      scope: ["automation:execute", "content:publish"],
      expectedValueHash: "a".repeat(64),
      status: "verified",
      proofValidUntil: new Date(Date.now() + 60_000),
      verifiedMethod: "dns_txt",
      lastObservationHash: "b".repeat(64),
      consumedAt: null,
      consumedByRegistryDigest: null
    }]);
    const prisma = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)) };
    const service = new AuthorizedSiteOnboardingService(prisma as never, { markWritten: vi.fn() } as never);

    const result = await service.intake({
      schemaVersion: 2,
      source: "verified portfolio",
      apply: true,
      entries: [{
        url: "https://www.example.com/",
        ownershipChallengeId: challengeId,
        cmsFamily: "wordpress",
        authMethod: "application_password",
        credentialVaultRef: "vault://veriflow/sites/example/wordpress"
      }]
    }, "admin-1");

    expect(result).toMatchObject({ mode: "apply", sitesCreated: 1, credentialsCreated: 1 });
    expect(tx.siteOwnershipChallenge.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: challengeId, status: "verified", consumedAt: null }),
      data: expect.objectContaining({ status: "consumed" })
    }));
    expect(tx.sitePermissionEvidence.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ownershipChallengeId: challengeId,
        evidenceType: "site-owner-approved",
        documentHash: `sha256:${"b".repeat(64)}`
      })
    });
  });

  it("rejects an ownership-derived credential API host outside the exact proved host", async () => {
    const challengeId = "challenge-12345678";
    const tx = transactionMock();
    tx.site.findMany.mockResolvedValueOnce([]);
    tx.siteOwnershipChallenge.findMany.mockResolvedValue([{
      id: challengeId,
      hostAscii: "www.example.com",
      siteDomain: "example.com",
      scope: ["automation:execute", "content:publish"],
      expectedValueHash: "a".repeat(64),
      status: "verified",
      proofValidUntil: new Date(Date.now() + 60_000),
      verifiedMethod: "dns_txt",
      lastObservationHash: "b".repeat(64),
      consumedAt: null,
      consumedByRegistryDigest: null
    }]);
    const prisma = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)) };
    const service = new AuthorizedSiteOnboardingService(prisma as never, { markWritten: vi.fn() } as never);

    await expect(service.intake({
      schemaVersion: 2,
      source: "host binding attack",
      apply: true,
      entries: [{
        url: "https://www.example.com/",
        ownershipChallengeId: challengeId,
        cmsFamily: "wordpress",
        authMethod: "application_password",
        credentialVaultRef: "vault://veriflow/sites/example/wordpress",
        apiBaseUrl: "https://evil.example.com/"
      }]
    }, "admin-1")).rejects.toMatchObject({
      response: expect.objectContaining({
        issues: [expect.objectContaining({ message: expect.stringContaining("must exactly match") })]
      })
    });

    expect(tx.site.createMany).not.toHaveBeenCalled();
    expect(tx.sitePermissionEvidence.create).not.toHaveBeenCalled();
    expect(tx.siteOwnershipChallenge.updateMany).not.toHaveBeenCalled();
  });
});

function transactionMock() {
  return {
    siteOnboardingReceipt: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ digest: "digest" })
    },
    site: {
      findMany: vi.fn(),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue(undefined)
    },
    sitePermissionEvidence: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      create: vi.fn().mockResolvedValue({ id: "evidence-1" })
    },
    siteOwnershipChallenge: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    sitePublishingCredential: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    siteStatusHistory: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    auditEvent: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      create: vi.fn().mockResolvedValue({ id: "audit" })
    }
  };
}

function existingSite(overrides: Record<string, unknown> = {}) {
  return { ...existingSiteShape(), ...overrides };
}

function existingSiteShape() {
  return {
    id: "site-1",
    url: "https://example.com/",
    domain: "example.com",
    status: "candidate",
    automationAllowed: false,
    permissionSource: null,
    notes: null,
    publishingCredentials: [] as Array<{
      cmsFamily: string;
      authMethod: string;
      vaultRef: string;
      apiBaseUrl: string | null;
      status: string;
      version: number;
    }>
  };
}
