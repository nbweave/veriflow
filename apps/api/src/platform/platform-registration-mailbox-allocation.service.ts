import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { Prisma, RegistrationMailboxLeaseReleaseReason, RegistrationMailboxLeaseStatus } from "@prisma/client";
import { FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS } from "@veriflow/shared";
import { PrismaService } from "../prisma/prisma.service";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { ScalingService } from "../common/scaling.service";
import { stableSerialize } from "./platform-domain";

export const REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION = "registration-mailbox-allocation-receipt-v1" as const;
export const REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION = "registration-mailbox-selection-v2" as const;
const REGISTRATION_MAILBOX_WRITER = buildWriterStamp("legacy-registration-mailbox-allocation");
export const REGISTRATION_MAILBOX_ALLOCATION_MIN_TTL_MS = FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS + 5 * 60_000;
/** A contested mailbox is an expected selection outcome, never a reason to
 * leave a fulfillment claim waiting behind another transaction. */
export class RegistrationMailboxAllocationContentionError extends Error {
  override readonly name = "RegistrationMailboxAllocationContentionError";
  constructor() { super("registration_mailbox_allocation_contention"); }
}
export type RegistrationMailboxAllocationInput = { domain: string; siteId: string; registrationPlanHash: string; purposeRevision: string; emailAccountId: string; selectionRank: number };
export type RegistrationMailboxAllocation = { ownerIdentity: string; leaseId: string; receiptId: string; allocationHash: string; status: RegistrationMailboxLeaseStatus; expiresAt: string; emailAccountId: string; selectionPolicyRevision: typeof REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION; mailBrokerReservationCreated: false; accountRowCreated: false; passwordSecretProvisioningRequired: true; captchaCapabilityReady: false; approvalSatisfied: false; executionEligible: false };

/** Primitive only: caller supplies an already eligible mailbox; no selection or external action occurs here. */
@Injectable()
export class PlatformRegistrationMailboxAllocationService {
  constructor(private readonly prisma: PrismaService, private readonly scaling: ScalingService) {}

  async acquire(input: RegistrationMailboxAllocationInput): Promise<RegistrationMailboxAllocation> {
    assertInput(input); const ownerIdentity = registrationAllocationOwnerIdentity(input);
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.registrationMailboxLease.findUnique({ where: { ownerIdentity }, include: { receipt: true } });
      if (existing) return existingAllocation(existing, input, ownerIdentity);
      const locks = await tx.$queryRaw<Array<{ acquired: boolean }>>(
        Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext(${`registration-mailbox:${input.emailAccountId}`})) AS acquired`,
      );
      if (locks[0]?.acquired !== true) throw new RegistrationMailboxAllocationContentionError();
      const claimedWhileWaiting = await tx.registrationMailboxLease.findUnique({ where: { ownerIdentity }, include: { receipt: true } });
      if (claimedWhileWaiting) return existingAllocation(claimedWhileWaiting, input, ownerIdentity);
      const now = new Date();
      await tx.registrationMailboxLease.updateMany({ where: { emailAccountId: input.emailAccountId, status: RegistrationMailboxLeaseStatus.active, expiresAt: { lte: now } }, data: { status: RegistrationMailboxLeaseStatus.expired, releasedAt: now, releaseReason: RegistrationMailboxLeaseReleaseReason.lease_expired, ...REGISTRATION_MAILBOX_WRITER } });
      const expiresAt = new Date(now.getTime() + Math.max(this.scaling.getPolicy().resourceLeaseTtlSeconds * 1000, REGISTRATION_MAILBOX_ALLOCATION_MIN_TTL_MS));
      const lease = await tx.registrationMailboxLease.create({ data: { ownerIdentity, domain: input.domain, siteId: input.siteId, registrationPlanHash: input.registrationPlanHash, emailAccountId: input.emailAccountId, expiresAt, policyVersion: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, ...REGISTRATION_MAILBOX_WRITER }, select: { id: true, status: true, expiresAt: true } });
      const canonical = receiptCanonical({ ownerIdentity, ...input, leaseId: lease.id });
      const receipt = await tx.registrationMailboxAllocationReceipt.create({ data: { ...canonical, allocationHash: digest(canonical), policyVersion: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, ...REGISTRATION_MAILBOX_WRITER }, select: { id: true, allocationHash: true } });
      return allocation({ ownerIdentity, leaseId: lease.id, receiptId: receipt.id, allocationHash: receipt.allocationHash, status: lease.status, expiresAt: lease.expiresAt, emailAccountId: input.emailAccountId });
    });
  }

  async release(input: { ownerIdentity: string; leaseId: string; reason: RegistrationMailboxLeaseReleaseReason }) {
    const now = new Date();
    const updated = await this.prisma.registrationMailboxLease.updateMany({ where: { id: input.leaseId, ownerIdentity: input.ownerIdentity, status: RegistrationMailboxLeaseStatus.active }, data: { status: RegistrationMailboxLeaseStatus.released, releasedAt: now, releaseReason: input.reason, ...REGISTRATION_MAILBOX_WRITER } });
    if (updated.count) return "RELEASED" as const;
    const lease = await this.prisma.registrationMailboxLease.findUnique({ where: { id: input.leaseId }, select: { ownerIdentity: true, status: true } });
    if (!lease || lease.ownerIdentity !== input.ownerIdentity) throw new Error("registration_mailbox_lease_owner_invalid");
    return lease.status === RegistrationMailboxLeaseStatus.released ? "ALREADY_RELEASED" as const : "EXPIRED" as const;
  }
}

export function registrationAllocationOwnerIdentity(input: Pick<RegistrationMailboxAllocationInput, "domain" | "registrationPlanHash" | "purposeRevision">) { return `registration_owner_${digest({ domain: input.domain, registrationPlanHash: input.registrationPlanHash, purposeRevision: input.purposeRevision })}`; }
function receiptCanonical(input: RegistrationMailboxAllocationInput & { ownerIdentity: string; leaseId: string }) { return { schemaVersion: REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION, ownerIdentity: input.ownerIdentity, domain: input.domain, siteId: input.siteId, registrationPlanHash: input.registrationPlanHash, emailAccountId: input.emailAccountId, leaseId: input.leaseId, selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, selectionRank: input.selectionRank }; }
export function registrationMailboxAllocationReceiptHash(receipt: { schemaVersion: string; ownerIdentity: string; domain: string; siteId: string; registrationPlanHash: string; emailAccountId: string; leaseId: string; selectionPolicyRevision: string; selectionRank: number }) { const { schemaVersion, ownerIdentity, domain, siteId, registrationPlanHash, emailAccountId, leaseId, selectionPolicyRevision, selectionRank } = receipt; return digest({ schemaVersion, ownerIdentity, domain, siteId, registrationPlanHash, emailAccountId, leaseId, selectionPolicyRevision, selectionRank }); }
function existingAllocation(lease: any, input: RegistrationMailboxAllocationInput, ownerIdentity: string) { if (lease.domain !== input.domain || lease.siteId !== input.siteId || lease.registrationPlanHash !== input.registrationPlanHash || lease.emailAccountId !== input.emailAccountId || !lease.receipt) throw new Error("registration_mailbox_allocation_owner_collision"); return allocation({ ownerIdentity, leaseId: lease.id, receiptId: lease.receipt.id, allocationHash: lease.receipt.allocationHash, status: lease.status, expiresAt: lease.expiresAt, emailAccountId: lease.emailAccountId }); }
function allocation(value: { ownerIdentity: string; leaseId: string; receiptId: string; allocationHash: string; status: RegistrationMailboxLeaseStatus; expiresAt: Date; emailAccountId: string }): RegistrationMailboxAllocation { return Object.freeze({ ...value, expiresAt: value.expiresAt.toISOString(), selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, mailBrokerReservationCreated: false as const, accountRowCreated: false as const, passwordSecretProvisioningRequired: true as const, captchaCapabilityReady: false as const, approvalSatisfied: false as const, executionEligible: false as const }); }
function assertInput(input: RegistrationMailboxAllocationInput) { if (!input || !/^[a-z0-9.-]+$/iu.test(input.domain) || !/^[a-f0-9]{64}$/u.test(input.registrationPlanHash) || !input.siteId || !input.emailAccountId || !input.purposeRevision || !Number.isInteger(input.selectionRank) || input.selectionRank < 0) throw new Error("registration_mailbox_allocation_input_invalid"); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
