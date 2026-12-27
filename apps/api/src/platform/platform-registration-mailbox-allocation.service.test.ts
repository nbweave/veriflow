import { afterEach, describe, expect, it, vi } from "vitest";
import { RegistrationMailboxLeaseStatus } from "@prisma/client";
import { PlatformRegistrationMailboxAllocationService, RegistrationMailboxAllocationContentionError, REGISTRATION_MAILBOX_ALLOCATION_MIN_TTL_MS, registrationAllocationOwnerIdentity } from "./platform-registration-mailbox-allocation.service";

const input = { domain: "directory-fixture-a.example", siteId: "site-1", registrationPlanHash: "a".repeat(64), purposeRevision: "registration-purpose-v1", emailAccountId: "email-1", selectionRank: 0 };

afterEach(() => vi.useRealTimers());

describe("registration mailbox allocation primitive", () => {
  it("uses a deterministic owner and atomically creates a lease plus immutable receipt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-08T00:00:00Z"));
    const tx: any = { registrationMailboxLease: { findUnique: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 0 })), create: vi.fn(async ({ data }: any) => ({ id: "lease-1", status: RegistrationMailboxLeaseStatus.active, expiresAt: data.expiresAt })) }, registrationMailboxAllocationReceipt: { create: vi.fn(async ({ data }: any) => ({ id: "receipt-1", allocationHash: data.allocationHash })) }, $queryRaw: vi.fn(async () => [{ acquired: true }]) };
    const prisma: any = { $transaction: vi.fn(async (work: any) => work(tx)) };
    const service = new PlatformRegistrationMailboxAllocationService(prisma, { getPolicy: () => ({ resourceLeaseTtlSeconds: 60 }) } as never);
    const result = await service.acquire(input);
    expect(result).toMatchObject({ ownerIdentity: registrationAllocationOwnerIdentity(input), leaseId: "lease-1", receiptId: "receipt-1", emailAccountId: "email-1", mailBrokerReservationCreated: false, accountRowCreated: false, passwordSecretProvisioningRequired: true, executionEligible: false });
    expect(tx.registrationMailboxLease.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ expiresAt: new Date(Date.parse("2026-08-08T00:00:00Z") + REGISTRATION_MAILBOX_ALLOCATION_MIN_TTL_MS) }) })); expect(tx.registrationMailboxAllocationReceipt.create).toHaveBeenCalledOnce(); expect(Object.isFrozen(result)).toBe(true);
  });
  it("replays the exact owner without allocating another mailbox and changes owner for plan changes", async () => {
    const owner = registrationAllocationOwnerIdentity(input); const existing = { id: "lease-1", domain: input.domain, siteId: input.siteId, registrationPlanHash: input.registrationPlanHash, emailAccountId: input.emailAccountId, status: RegistrationMailboxLeaseStatus.active, expiresAt: new Date("2026-08-08T01:00:00Z"), receipt: { id: "receipt-1", allocationHash: "b".repeat(64) } };
    const tx: any = { registrationMailboxLease: { findUnique: vi.fn(async () => existing) } }; const prisma: any = { $transaction: vi.fn(async (work: any) => work(tx)) };
    const result = await new PlatformRegistrationMailboxAllocationService(prisma, {} as never).acquire(input);
    expect(result.ownerIdentity).toBe(owner); expect(result.leaseId).toBe("lease-1"); expect(registrationAllocationOwnerIdentity({ ...input, registrationPlanHash: "c".repeat(64) })).not.toBe(owner);
  });

  it("fails immediately when another allocator holds the selected mailbox lock", async () => {
    const tx: any = {
      registrationMailboxLease: { findUnique: vi.fn(async () => null) },
      $queryRaw: vi.fn(async () => [{ acquired: false }]),
    };
    const prisma: any = { $transaction: vi.fn(async (work: any) => work(tx)) };
    await expect(new PlatformRegistrationMailboxAllocationService(prisma, {} as never).acquire(input))
      .rejects.toBeInstanceOf(RegistrationMailboxAllocationContentionError);
  });
});
