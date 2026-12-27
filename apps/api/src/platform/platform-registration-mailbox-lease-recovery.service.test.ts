import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { RegistrationMailboxLeaseReleaseReason, RegistrationMailboxLeaseStatus } from "@prisma/client";
import { stableSerialize } from "./platform-domain";
import { PlatformRegistrationMailboxLeaseRecoveryService } from "./platform-registration-mailbox-lease-recovery.service";
import { REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION, REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION } from "./platform-registration-mailbox-allocation.service";

const planHash = "a".repeat(64), oldHash = "b".repeat(64), owner = "registration_owner_old", asOf = "2026-08-08T18:42:28.181Z";
function receipt() { const value = { schemaVersion: REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION, ownerIdentity: owner, domain: "directory-fixture-a.example", siteId: "site-1", registrationPlanHash: planHash, emailAccountId: "mailbox-old", leaseId: "lease-old", selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, selectionRank: 0 }; return { id: "receipt-old", ...value, allocationHash: createHash("sha256").update(stableSerialize(value)).digest("hex") }; }
function input() { return { domain: "directory-fixture-a.example", registrationPlanHash: planHash, basePurposeRevision: "directory_fixture_a-clean-registration-v1", expectedSelectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, oldLeaseId: "lease-old", oldReceiptId: "receipt-old", expectedOldReceiptHash: receipt().allocationHash, expectedOldOwnerIdentity: owner, asOf }; }
function harness(options: { enabled?: boolean; old?: any; recovery?: any; stale?: Array<{ id: string }>; staleLifecycles?: Array<{ id: string }> } = {}) {
  const old = options.old ?? { id: "lease-old", domain: "directory-fixture-a.example", registrationPlanHash: planHash, ownerIdentity: owner, status: RegistrationMailboxLeaseStatus.active, expiresAt: new Date("2026-08-08T18:21:12.521Z"), emailAccountId: "mailbox-old", receipt: receipt() };
  const prisma: any = {
    registrationMailboxLease: { findMany: vi.fn(async () => options.stale ?? []), findUnique: vi.fn(async ({ where }: any) => where.id ? old : options.recovery ?? null), updateMany: vi.fn(async () => ({ count: 1 })) },
    registrationMailReservationLifecycle: { findMany: vi.fn(async () => options.staleLifecycles ?? []), updateMany: vi.fn(async () => ({ count: options.staleLifecycles?.length ?? 0 })) },
  };
  const allocate = vi.fn(async (value: any) => ({ ownerIdentity: "recovery-owner", eligibilityCount: 1, selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, candidateAttemptBound: 16, candidateAttempts: 1, allocation: { ownerIdentity: "recovery-owner", leaseId: "lease-new", receiptId: "receipt-new", allocationHash: oldHash, status: "active", expiresAt: "2026-08-08T19:42:28.181Z", emailAccountId: "mailbox-old" }, request: value }));
  const allocator = { allocate, allocateForCurrentClaim: allocate };
  return { prisma, allocator, service: new PlatformRegistrationMailboxLeaseRecoveryService(prisma, { enabled: vi.fn(() => options.enabled ?? true) } as never, allocator as never) };
}

describe("registration mailbox lease recovery", () => {
  it("expires a bounded oldest-first set without deleting receipt history", async () => {
    const { service, prisma } = harness({ stale: [{ id: "lease-a" }, { id: "lease-b" }] });
    await expect(service.expireStale(new Date(asOf), 2)).resolves.toBe(1);
    expect(prisma.registrationMailboxLease.findMany).toHaveBeenCalledWith({ where: { status: "active", expiresAt: { lte: new Date(asOf) } }, select: { id: true }, orderBy: [{ expiresAt: "asc" }, { id: "asc" }], take: 2 });
    expect(prisma.registrationMailboxLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["lease-a", "lease-b"] }, status: "active", expiresAt: { lte: new Date(asOf) } }, data: expect.objectContaining({ status: "expired", releaseReason: "lease_expired" }) }));
  });
  it("expires stale mail reservation lifecycles so expired active rows cannot block retries", async () => {
    const { service, prisma } = harness({ stale: [], staleLifecycles: [{ id: "lifecycle-a" }, { id: "lifecycle-b" }] });
    await expect(service.expireStale(new Date(asOf), 2)).resolves.toBe(2);
    expect(prisma.registrationMailboxLease.updateMany).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findMany).toHaveBeenCalledWith({ where: { status: { in: ["ACTIVE", "RESERVING"] }, expiresAt: { lte: new Date(asOf) }, expiredAt: null }, select: { id: true }, orderBy: [{ expiresAt: "asc" }, { id: "asc" }], take: 2 });
    expect(prisma.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["lifecycle-a", "lifecycle-b"] }, status: { in: ["ACTIVE", "RESERVING"] }, expiresAt: { lte: new Date(asOf) }, expiredAt: null }, data: { status: "EXPIRED", expiredAt: new Date(asOf) } });
  });
  it("fails at the feature gate before any lifecycle write", async () => {
    const { service, prisma, allocator } = harness({ enabled: false });
    await expect(service.recover(input())).rejects.toThrow("registration_mailbox_lease_recovery_disabled");
    expect(prisma.registrationMailboxLease.findUnique).not.toHaveBeenCalled(); expect(prisma.registrationMailboxLease.updateMany).not.toHaveBeenCalled(); expect(allocator.allocate).not.toHaveBeenCalled();
  });
  it("recovers through the bounded allocator for a separately validated current claim", async () => {
    const { service, allocator } = harness({ enabled: false });
    await expect(service.recoverForCurrentClaim(input())).resolves.toMatchObject({ allocation: { allocation: { leaseId: "lease-new" } } });
    expect(allocator.allocateForCurrentClaim).toHaveBeenCalledOnce();
  });
  it("expires the exact old lease then deterministically delegates one replacement allocation", async () => {
    const { service, prisma, allocator } = harness(); const result = await service.recover(input());
    expect(result).toMatchObject({ oldLease: { id: "lease-old", effectiveState: "EXPIRED", receiptUnchanged: true }, recoveryPurposeRevision: "directory_fixture_a-clean-registration-v1:registration-mailbox-lease-recovery-v1:lease-old", allocation: { allocation: { leaseId: "lease-new" } } });
    expect(prisma.registrationMailboxLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "lease-old", status: "active", expiresAt: { lte: new Date(asOf) } }), data: expect.objectContaining({ status: "expired", releaseReason: "lease_expired" }) }));
    expect(allocator.allocate).toHaveBeenCalledWith(expect.objectContaining({ purposeRevision: "directory_fixture_a-clean-registration-v1:registration-mailbox-lease-recovery-v1:lease-old" })); expect(Object.isFrozen(result)).toBe(true);
  });
  it("recovers a lease already normalized by periodic expiry without writing it twice", async () => {
    const old = { id: "lease-old", domain: "directory-fixture-a.example", registrationPlanHash: planHash, ownerIdentity: owner, status: RegistrationMailboxLeaseStatus.expired, expiresAt: new Date("2026-08-08T18:21:12.521Z"), releasedAt: new Date(asOf), releaseReason: RegistrationMailboxLeaseReleaseReason.lease_expired, emailAccountId: "mailbox-old", receipt: receipt() };
    const { service, prisma, allocator } = harness({ old });
    await expect(service.recover(input())).resolves.toMatchObject({ allocation: { allocation: { leaseId: "lease-new" } } });
    expect(prisma.registrationMailboxLease.updateMany).not.toHaveBeenCalled();
    expect(allocator.allocate).toHaveBeenCalledOnce();
  });
  it("rejects a non-expired lease, a wrong receipt, and an inactive recovery replay", async () => {
    const future = { id: "lease-old", domain: "directory-fixture-a.example", registrationPlanHash: planHash, ownerIdentity: owner, status: "active", expiresAt: new Date("2026-08-08T19:42:28.181Z"), emailAccountId: "mailbox-old", receipt: receipt() };
    await expect(harness({ old: future }).service.recover(input())).rejects.toThrow("registration_mailbox_lease_recovery_old_lineage_invalid");
    await expect(harness({ old: { ...future, expiresAt: new Date("2026-08-08T18:21:12.521Z"), receipt: { ...receipt(), allocationHash: oldHash } } }).service.recover(input())).rejects.toThrow("registration_mailbox_lease_recovery_old_lineage_invalid");
    await expect(harness({ recovery: { status: "expired", expiresAt: new Date("2026-08-08T18:21:12.521Z") } }).service.recover(input())).rejects.toThrow("registration_mailbox_lease_recovery_attempt_not_active");
  });
});
