import { BadRequestException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { SitePermissionEvidenceIntakeService } from "./site-permission-evidence-intake.service";
import { parseSitePermissionEvidenceRegistry, permissionEvidenceMarker } from "./site-permission-evidence-registry";

const entry = {
  domain: "example.com",
  evidenceType: "written-permission",
  evidenceReference: "signed letter LEGAL-7",
  note: "Stored in the legal evidence vault"
};

describe("SitePermissionEvidenceIntakeService", () => {
  it("performs a read-only dry-run by default", async () => {
    const site = existingSite();
    const prisma = {
      site: { findMany: vi.fn().mockResolvedValue([site]) },
      $transaction: vi.fn()
    };
    const auditContext = { markWritten: vi.fn() };
    const service = new SitePermissionEvidenceIntakeService(prisma as never, auditContext as never);

    const result = await service.intake({ source: "legal registry", entries: [entry] }, "user-1");

    expect(result).toMatchObject({
      mode: "dry-run",
      applied: 0,
      validated: 1,
      safety: {
        statusChanged: false,
        automationAllowedChanged: false,
        externalMutationCreated: false
      }
    });
    expect(result.sites[0]).toMatchObject({
      status: "candidate",
      automationAllowed: false,
      proposedPermissionSource: "written-permission: signed letter LEGAL-7"
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(auditContext.markWritten).not.toHaveBeenCalled();
  });

  it("applies evidence atomically while preserving status, automation flag, provenance, and audit history", async () => {
    const site = existingSite();
    const tx = {
      site: {
        findMany: vi.fn().mockResolvedValue([site]),
        update: vi.fn().mockResolvedValue(undefined)
      },
      siteStatusHistory: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
      sitePermissionEvidence: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
      auditEvent: {
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
        create: vi.fn().mockResolvedValue({ id: "audit-batch" })
      }
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    };
    const auditContext = { markWritten: vi.fn() };
    const service = new SitePermissionEvidenceIntakeService(prisma as never, auditContext as never);

    const result = await service.intake({ source: "legal registry", apply: true, entries: [entry] }, "user-1");

    expect(result).toMatchObject({
      mode: "apply",
      applied: 1,
      replayed: 0,
      evidenceCreated: 1,
      evidenceReplayed: 0,
      validated: 1
    });
    expect(tx.sitePermissionEvidence.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        siteId: "site-1",
        evidenceType: "written-permission",
        scope: ["content:publish", "automation:execute"],
        appliedByUserId: "user-1"
      })],
      skipDuplicates: true
    });
    expect(tx.site.update).toHaveBeenCalledTimes(1);
    const update = tx.site.update.mock.calls[0][0];
    expect(update.data).toMatchObject({
      permissionSource: "written-permission: signed letter LEGAL-7",
      notes: expect.stringContaining("source=legal registry")
    });
    expect(update.data).not.toHaveProperty("status");
    expect(update.data).not.toHaveProperty("automationAllowed");
    expect(tx.siteStatusHistory.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        siteId: "site-1",
        from: "candidate",
        to: "candidate",
        reason: expect.stringContaining("status=candidate (unchanged)")
      })]
    });
    expect(tx.auditEvent.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        userId: "user-1",
        action: "site.permission_evidence.apply",
        entityId: "site-1",
        metadata: expect.objectContaining({
          statusBefore: "candidate",
          statusAfter: "candidate",
          automationAllowedBefore: false,
          automationAllowedAfter: false
        })
      })]
    });
    expect(tx.auditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "site.permission_evidence.registry_apply",
        metadata: expect.objectContaining({ statusMutation: false, externalMutation: false })
      })
    });
    expect(auditContext.markWritten).toHaveBeenCalledOnce();
  });

  it("is idempotent for the same registry digest", async () => {
    const input = { source: "legal registry", apply: true, entries: [entry] };
    const parsed = parseSitePermissionEvidenceRegistry(input);
    const site = existingSite({
      permissionSource: "written-permission: signed letter LEGAL-7",
      notes: `Existing note\n${permissionEvidenceMarker(parsed.digest)}`
    });
    const tx = {
      site: { findMany: vi.fn().mockResolvedValue([site]), update: vi.fn() },
      siteStatusHistory: { createMany: vi.fn() },
      sitePermissionEvidence: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
      auditEvent: { createMany: vi.fn(), create: vi.fn().mockResolvedValue({ id: "audit-batch" }) }
    };
    const prisma = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)) };
    const service = new SitePermissionEvidenceIntakeService(prisma as never, { markWritten: vi.fn() } as never);

    const result = await service.intake(input, "user-1");

    expect(result).toMatchObject({ applied: 0, replayed: 1, evidenceCreated: 0, evidenceReplayed: 1 });
    expect(tx.site.update).not.toHaveBeenCalled();
    expect(tx.siteStatusHistory.createMany).not.toHaveBeenCalled();
    expect(tx.auditEvent.createMany).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).toHaveBeenCalledOnce();
  });

  it("rejects unknown domains before any apply mutation", async () => {
    const tx = {
      site: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
      siteStatusHistory: { createMany: vi.fn() },
      sitePermissionEvidence: { createMany: vi.fn() },
      auditEvent: { createMany: vi.fn(), create: vi.fn() }
    };
    const prisma = { $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)) };
    const service = new SitePermissionEvidenceIntakeService(prisma as never, { markWritten: vi.fn() } as never);

    await expect(service.intake({ source: "legal registry", apply: true, entries: [entry] }, "user-1"))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tx.site.update).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });
});

function existingSite(overrides: Partial<ReturnType<typeof existingSiteShape>> = {}) {
  return { ...existingSiteShape(), ...overrides };
}

function existingSiteShape() {
  return {
    id: "site-1",
    domain: "example.com",
    status: "candidate",
    automationAllowed: false,
    permissionSource: "MVP4 candidate intake upload",
    notes: "Existing note"
  };
}
