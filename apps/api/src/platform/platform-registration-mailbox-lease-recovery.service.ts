import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { RegistrationMailboxLeaseReleaseReason, RegistrationMailboxLeaseStatus } from "@prisma/client";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION, REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, registrationAllocationOwnerIdentity, registrationMailboxAllocationReceiptHash } from "./platform-registration-mailbox-allocation.service";
import { PlatformRegistrationResourceAllocatorService, type RegistrationResourceAllocation } from "./platform-registration-resource-allocator.service";

export const REGISTRATION_MAILBOX_LEASE_RECOVERY_REVISION = "registration-mailbox-lease-recovery-v1" as const;
const REGISTRATION_MAILBOX_RECOVERY_WRITER = buildWriterStamp("legacy-registration-mailbox-lease-recovery");
export type RegistrationMailboxLeaseRecoveryInput = { domain: string; registrationPlanHash: string; basePurposeRevision: string; expectedSelectionPolicyRevision: string; oldLeaseId: string; oldReceiptId: string; expectedOldReceiptHash: string; expectedOldOwnerIdentity: string; asOf: string };
export type RegistrationMailboxLeaseRecovery = { oldLease: { id: string; effectiveState: "EXPIRED"; receiptUnchanged: true }; recoveryPurposeRevision: string; allocation: RegistrationResourceAllocation };

/** Converts one expired allocation into a separately proven replacement; it never renews a lease in place. */
@Injectable()
export class PlatformRegistrationMailboxLeaseRecoveryService {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly allocator: PlatformRegistrationResourceAllocatorService) {}

  async expireStale(asOf = new Date(), limit = 100) {
    const take = Math.max(1, Math.min(500, Math.trunc(limit)));
    const stale = await this.prisma.registrationMailboxLease.findMany({
      where: { status: RegistrationMailboxLeaseStatus.active, expiresAt: { lte: asOf } },
      select: { id: true },
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
      take,
    });
    const leaseResult = stale.length ? await this.prisma.registrationMailboxLease.updateMany({
      where: { id: { in: stale.map(({ id }) => id) }, status: RegistrationMailboxLeaseStatus.active, expiresAt: { lte: asOf } },
      data: { status: RegistrationMailboxLeaseStatus.expired, releasedAt: asOf, releaseReason: RegistrationMailboxLeaseReleaseReason.lease_expired, ...REGISTRATION_MAILBOX_RECOVERY_WRITER },
    }) : { count: 0 };
    const lifecycleModel = (this.prisma as any).registrationMailReservationLifecycle;
    if (!lifecycleModel) return leaseResult.count;
    const staleLifecycles = await lifecycleModel.findMany({
      where: { status: { in: ["ACTIVE", "RESERVING"] }, expiresAt: { lte: asOf }, expiredAt: null },
      select: { id: true },
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
      take,
    });
    if (!staleLifecycles.length) return leaseResult.count;
    const lifecycleResult = await lifecycleModel.updateMany({
      where: { id: { in: staleLifecycles.map(({ id }: { id: string }) => id) }, status: { in: ["ACTIVE", "RESERVING"] }, expiresAt: { lte: asOf }, expiredAt: null },
      data: { status: "EXPIRED", expiredAt: asOf },
    });
    return leaseResult.count + lifecycleResult.count;
  }

  async recover(input: RegistrationMailboxLeaseRecoveryInput): Promise<RegistrationMailboxLeaseRecovery> {
    if (!this.flags.enabled("REGISTRATION_RESOURCE_ALLOCATION_ENABLED")) throw new Error("registration_mailbox_lease_recovery_disabled");
    return this.recoverCore(input, false);
  }

  /** The caller must already hold a validated current fulfillment work claim. */
  async recoverForCurrentClaim(input: RegistrationMailboxLeaseRecoveryInput): Promise<RegistrationMailboxLeaseRecovery> {
    return this.recoverCore(input, true);
  }

  private async recoverCore(input: RegistrationMailboxLeaseRecoveryInput, currentClaim: boolean): Promise<RegistrationMailboxLeaseRecovery> {
    const value = assertInput(input);
    const oldLease = await this.prisma.registrationMailboxLease.findUnique({ where: { id: value.oldLeaseId }, include: { receipt: true } });
    if (!oldLease) throw new Error("registration_mailbox_lease_recovery_old_lease_missing");
    assertOldLease(oldLease, value);
    const recoveryPurposeRevision = `${value.basePurposeRevision}:${REGISTRATION_MAILBOX_LEASE_RECOVERY_REVISION}:${oldLease.id}`;
    const recoveryOwnerIdentity = registrationAllocationOwnerIdentity({ domain: value.domain, registrationPlanHash: value.registrationPlanHash, purposeRevision: recoveryPurposeRevision });
    const existingRecovery = await this.prisma.registrationMailboxLease.findUnique({ where: { ownerIdentity: recoveryOwnerIdentity }, select: { status: true, expiresAt: true } });
    if (!existingRecovery) {
      if (oldLease.status === RegistrationMailboxLeaseStatus.active) {
        const expired = await this.prisma.registrationMailboxLease.updateMany({ where: { id: oldLease.id, ownerIdentity: value.expectedOldOwnerIdentity, status: RegistrationMailboxLeaseStatus.active, expiresAt: { lte: new Date(value.asOf) } }, data: { status: RegistrationMailboxLeaseStatus.expired, releasedAt: new Date(value.asOf), releaseReason: RegistrationMailboxLeaseReleaseReason.lease_expired, ...REGISTRATION_MAILBOX_RECOVERY_WRITER } });
        if (expired.count !== 1) {
          const current = await this.prisma.registrationMailboxLease.findUnique({ where: { id: oldLease.id }, select: { status: true, releaseReason: true } });
          if (current?.status !== RegistrationMailboxLeaseStatus.expired || current.releaseReason !== RegistrationMailboxLeaseReleaseReason.lease_expired) throw new Error("registration_mailbox_lease_recovery_stale");
        }
      }
    } else if (existingRecovery.status !== RegistrationMailboxLeaseStatus.active || existingRecovery.expiresAt <= new Date(value.asOf)) {
      throw new Error("registration_mailbox_lease_recovery_attempt_not_active");
    }
    const allocationInput = { domain: value.domain, registrationPlanHash: value.registrationPlanHash, purposeRevision: recoveryPurposeRevision, expectedSelectionPolicyRevision: value.expectedSelectionPolicyRevision, asOf: value.asOf };
    const allocation = currentClaim
      ? await this.allocator.allocateForCurrentClaim(allocationInput)
      : await this.allocator.allocate(allocationInput);
    return freeze({ oldLease: { id: oldLease.id, effectiveState: "EXPIRED", receiptUnchanged: true }, recoveryPurposeRevision, allocation });
  }
}

function assertInput(input: RegistrationMailboxLeaseRecoveryInput) {
  if (!input || !domain(input.domain) || !hash(input.registrationPlanHash) || !input.basePurposeRevision || input.expectedSelectionPolicyRevision !== REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION || !input.oldLeaseId || !input.oldReceiptId || !hash(input.expectedOldReceiptHash) || !input.expectedOldOwnerIdentity || Number.isNaN(Date.parse(input.asOf))) throw new Error("registration_mailbox_lease_recovery_input_invalid");
  return { ...input, domain: input.domain.toLowerCase() };
}
function assertOldLease(lease: any, input: RegistrationMailboxLeaseRecoveryInput) {
  const receipt = lease.receipt;
  const expiredState = lease.status === RegistrationMailboxLeaseStatus.active
    || lease.status === RegistrationMailboxLeaseStatus.expired && lease.releaseReason === RegistrationMailboxLeaseReleaseReason.lease_expired && lease.releasedAt instanceof Date;
  if (lease.domain !== input.domain || lease.registrationPlanHash !== input.registrationPlanHash || lease.ownerIdentity !== input.expectedOldOwnerIdentity || !expiredState || !(lease.expiresAt instanceof Date) || lease.expiresAt > new Date(input.asOf) || !receipt || receipt.schemaVersion !== REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION || receipt.id !== input.oldReceiptId || receipt.allocationHash !== input.expectedOldReceiptHash || receipt.ownerIdentity !== lease.ownerIdentity || receipt.registrationPlanHash !== lease.registrationPlanHash || receipt.emailAccountId !== lease.emailAccountId || receipt.leaseId !== lease.id || receipt.selectionPolicyRevision !== REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION || receiptHash(receipt) !== receipt.allocationHash) throw new Error("registration_mailbox_lease_recovery_old_lineage_invalid");
}
function receiptHash(receipt: { schemaVersion: string; ownerIdentity: string; domain: string; siteId: string; registrationPlanHash: string; emailAccountId: string; leaseId: string; selectionPolicyRevision: string; selectionRank: number }) { return registrationMailboxAllocationReceiptHash(receipt); }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { return Object.freeze(value); }
