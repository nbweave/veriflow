import { PlatformMailboxHealthService } from "./platform-mailbox-health.service";
import { createHash } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { registrationProvisioningSecretReady } from "../common/secret-store";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION, REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, registrationAllocationOwnerIdentity, registrationMailboxAllocationReceiptHash, type RegistrationMailboxAllocation } from "./platform-registration-mailbox-allocation.service";
import { PlatformRegistrationResourceAllocatorService } from "./platform-registration-resource-allocator.service";
import { PlatformRegistrationMailboxLeaseRecoveryService } from "./platform-registration-mailbox-lease-recovery.service";
import { PlatformRegistrationAccountMailboxBindingService, type RegistrationAccountMailboxBinding } from "./platform-registration-account-mailbox-binding.service";
import { PlatformRegistrationFieldValueProvisioningService } from "./platform-registration-field-value-provisioning.service";
import { registrationFieldProvisioningIdentifier, registrationFieldProvisioningSecretRef } from "./platform-registration-field-value-provisioning.service";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";

export const REGISTRATION_PRE_SUBMIT_PREPARATION_SCHEMA_VERSION = "registration-pre-submit-preparation-v1" as const;
/** Preserves the already-issued allocation lineage; a new policy needs a new explicit module. */
export const REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION = "directory_fixture_a-clean-registration-v1" as const;
const MAX_DETERMINISTIC_RECOVERY_DEPTH = 8 as const;

export type RegistrationPreSubmitPreparationInput = { domain: string; registrationPlan: RegistrationBoundaryPlan; expectedRegistrationPlanHash: string; expectedPreparationPolicyRevision: string; allocationPurposeRevision?: string; asOf: string };
export type RegistrationPreSubmitPreparationResult = {
  schemaVersion: typeof REGISTRATION_PRE_SUBMIT_PREPARATION_SCHEMA_VERSION; domain: string; registrationPlanHash: string;
  allocation: { mailboxId: string; leaseId: string; receiptId: string; receiptHash: string; recoveredDuringRun: boolean };
  binding: { bindingHash: string; status: "BINDING_READY" };
  values: { loginIdentifierReady: true; emailReady: true; passwordSecretReady: true; passwordConfirmationReady: true };
  unresolved: { captcha: true; approval: true; mailBrokerReservation: true }; executionEligible: false; preparationHash: string;
};

/** Bounded control flow only: allocation, recovery, binding, and provisioning retain their own authority. */
@Injectable()
export class PlatformRegistrationPreSubmitPreparationService {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly allocator: PlatformRegistrationResourceAllocatorService, private readonly recovery: PlatformRegistrationMailboxLeaseRecoveryService, private readonly bindings: PlatformRegistrationAccountMailboxBindingService, private readonly provisioning: PlatformRegistrationFieldValueProvisioningService, @Optional() private readonly health?: PlatformMailboxHealthService) {}

  async prepare(input: RegistrationPreSubmitPreparationInput): Promise<RegistrationPreSubmitPreparationResult> {
    if (!this.flags.enabled("REGISTRATION_PREPARATION_ENABLED")) throw new Error("registration_pre_submit_preparation_disabled");
    return this.prepareCore(input, false);
  }

  /** The caller must already hold a validated current fulfillment work claim. */
  async prepareForCurrentClaim(input: RegistrationPreSubmitPreparationInput): Promise<RegistrationPreSubmitPreparationResult> {
    return this.prepareCore(input, true);
  }

  private async prepareCore(input: RegistrationPreSubmitPreparationInput, currentClaim: boolean): Promise<RegistrationPreSubmitPreparationResult> {
    const value = assertInput(input);
    const resolved = await this.resolveAllocation(value, true, currentClaim);
    await this.health?.ensureBoundMailbox(resolved.allocation.emailAccountId);
    const binding = await this.bindings.bind({ domain: value.domain, registrationPlan: value.registrationPlan, expectedRegistrationPlanHash: value.expectedRegistrationPlanHash, asOf: new Date(Math.max(Date.parse(value.asOf), Date.now())).toISOString(), emailAccountId: resolved.allocation.emailAccountId, expectedAllocation: allocationLineage(resolved.allocation) });
    if (binding.status !== "BINDING_READY" || binding.mailbox.emailAccountId !== resolved.allocation.emailAccountId) throw new Error("registration_pre_submit_preparation_binding_blocked");
    const provisioningInput = { domain: value.domain, planHash: value.expectedRegistrationPlanHash, bindingHash: binding.bindingHash, owner: resolved.allocation.ownerIdentity, leaseId: resolved.allocation.leaseId, receiptId: resolved.allocation.receiptId, receiptHash: resolved.allocation.allocationHash, emailAccountId: resolved.allocation.emailAccountId, asOf: value.asOf };
    const provisioned = currentClaim
      ? await this.provisioning.provisionForCurrentClaim(provisioningInput)
      : await this.provisioning.provision(provisioningInput);
    if (!provisioned.loginIdentifierReady || !provisioned.passwordReady || !provisioned.passwordConfirmationSameSecret || provisioned.siteAccountCredentialCreated || provisioned.mailBrokerReservationCreated || provisioned.executionEligible) throw new Error("registration_pre_submit_preparation_provisioning_invalid");
    return preparationResult(value.domain, value.expectedRegistrationPlanHash, resolved.allocation, resolved.recovered, binding);
  }

  async verify(input: RegistrationPreSubmitPreparationInput & { expectedPreparationHash: string }): Promise<RegistrationPreSubmitPreparationResult> {
    if (!hash(input.expectedPreparationHash)) throw new Error("registration_pre_submit_preparation_hash_invalid");
    const result = await this.inspect(input);
    if (result.preparationHash !== input.expectedPreparationHash) throw new Error("registration_pre_submit_preparation_hash_mismatch"); return result;
  }

  /** Read-only exact-current inspection for parent orchestration. It never allocates, recovers, or provisions. */
  async inspect(input: RegistrationPreSubmitPreparationInput): Promise<RegistrationPreSubmitPreparationResult> {
    const value = assertInput(input);
    const resolved = await this.resolveAllocation(value, false, false);
    const binding = await this.bindings.bind({ domain: value.domain, registrationPlan: value.registrationPlan, expectedRegistrationPlanHash: value.expectedRegistrationPlanHash, asOf: value.asOf, emailAccountId: resolved.allocation.emailAccountId, expectedAllocation: allocationLineage(resolved.allocation) });
    if (binding.status !== "BINDING_READY" || binding.mailbox.emailAccountId !== resolved.allocation.emailAccountId) throw new Error("registration_pre_submit_preparation_binding_blocked");
    const secretBinding = { domain: value.domain, siteId: await this.siteId(value.domain), emailAccountId: resolved.allocation.emailAccountId, registrationPlanHash: value.expectedRegistrationPlanHash, bindingHash: binding.bindingHash, ownerIdentity: resolved.allocation.ownerIdentity, leaseId: resolved.allocation.leaseId, receiptId: resolved.allocation.receiptId };
    const ready = await registrationProvisioningSecretReady(registrationFieldProvisioningSecretRef({ planHash: value.expectedRegistrationPlanHash, bindingHash: binding.bindingHash, owner: resolved.allocation.ownerIdentity, leaseId: resolved.allocation.leaseId, receiptId: resolved.allocation.receiptId }), secretBinding, registrationFieldProvisioningIdentifier(value.expectedRegistrationPlanHash, resolved.allocation.ownerIdentity));
    if (!ready) throw new Error("registration_pre_submit_preparation_secret_unavailable");
    return preparationResult(value.domain, value.expectedRegistrationPlanHash, resolved.allocation, resolved.recovered, binding);
  }

  private async resolveAllocation(input: ReturnType<typeof assertInput>, allowMutation: boolean, currentClaim: boolean): Promise<{ allocation: RegistrationMailboxAllocation; recovered: boolean }> {
    let purpose = input.allocationPurposeRevision ?? input.expectedPreparationPolicyRevision;
    for (let depth = 0; depth < MAX_DETERMINISTIC_RECOVERY_DEPTH; depth += 1) {
      const owner = registrationAllocationOwnerIdentity({ domain: input.domain, registrationPlanHash: input.expectedRegistrationPlanHash, purposeRevision: purpose });
      const lease: any = await this.prisma.registrationMailboxLease.findUnique({ where: { ownerIdentity: owner }, include: { receipt: true } });
      if (!lease) {
        if (depth || !allowMutation) throw new Error("registration_pre_submit_preparation_recovery_lineage_missing");
        const allocationInput = { domain: input.domain, registrationPlanHash: input.expectedRegistrationPlanHash, purposeRevision: purpose, expectedSelectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, asOf: input.asOf };
        const allocation = (currentClaim
          ? await this.allocator.allocateForCurrentClaim(allocationInput)
          : await this.allocator.allocate(allocationInput)).allocation;
        return { allocation, recovered: false };
      }
      if (!(lease.expiresAt instanceof Date) || lease.status !== "active" && lease.status !== "expired") throw new Error("registration_pre_submit_preparation_allocation_lineage_invalid");
      if (lease.status === "active" && lease.expiresAt > new Date(input.asOf)) return { allocation: currentAllocation(lease, input), recovered: depth > 0 };
      const recoveryPurpose = `${purpose}:registration-mailbox-lease-recovery-v1:${lease.id}`;
      const successorOwner = registrationAllocationOwnerIdentity({ domain: input.domain, registrationPlanHash: input.expectedRegistrationPlanHash, purposeRevision: recoveryPurpose });
      const successor = await this.prisma.registrationMailboxLease.findUnique({ where: { ownerIdentity: successorOwner }, include: { receipt: true } });
      if (successor) { purpose = recoveryPurpose; continue; }
      if (!allowMutation) throw new Error("registration_pre_submit_preparation_expired");
      if (lease.expiresAt > new Date(input.asOf)) throw new Error("registration_pre_submit_preparation_allocation_lineage_invalid");
      const recoveryInput = { domain: input.domain, registrationPlanHash: input.expectedRegistrationPlanHash, basePurposeRevision: purpose, expectedSelectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, oldLeaseId: lease.id, oldReceiptId: lease.receipt?.id, expectedOldReceiptHash: lease.receipt?.allocationHash, expectedOldOwnerIdentity: owner, asOf: input.asOf };
      const recovery = currentClaim
        ? await this.recovery.recoverForCurrentClaim(recoveryInput)
        : await this.recovery.recover(recoveryInput);
      return { allocation: recovery.allocation.allocation, recovered: true };
    }
    throw new Error("registration_pre_submit_preparation_recovery_depth_exceeded");
  }
  private async siteId(domain: string) { const site = await this.prisma.site.findUnique({ where: { domain }, select: { id: true } }); if (!site) throw new Error("registration_pre_submit_preparation_site_missing"); return site.id; }
}

function preparationResult(domain: string, registrationPlanHash: string, allocation: RegistrationMailboxAllocation, recovered: boolean, binding: RegistrationAccountMailboxBinding): RegistrationPreSubmitPreparationResult {
  const canonical = { schemaVersion: REGISTRATION_PRE_SUBMIT_PREPARATION_SCHEMA_VERSION, domain, registrationPlanHash, allocation: { mailboxId: allocation.emailAccountId, leaseId: allocation.leaseId, receiptId: allocation.receiptId, receiptHash: allocation.allocationHash, recoveredDuringRun: recovered }, binding: { bindingHash: binding.bindingHash, status: "BINDING_READY" as const }, values: { loginIdentifierReady: true as const, emailReady: true as const, passwordSecretReady: true as const, passwordConfirmationReady: true as const }, unresolved: { captcha: true as const, approval: true as const, mailBrokerReservation: true as const }, executionEligible: false as const };
  return freeze({ ...canonical, preparationHash: digest(canonical) });
}

function assertInput(input: RegistrationPreSubmitPreparationInput) {
  if (!input || !domain(input.domain) || !hash(input.expectedRegistrationPlanHash) || input.expectedPreparationPolicyRevision !== REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION
    || input.allocationPurposeRevision !== undefined && (input.allocationPurposeRevision.length > 256 || !input.allocationPurposeRevision.startsWith(`${REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION}:`))
    || Number.isNaN(Date.parse(input.asOf)) || input.registrationPlan?.status !== "DECLARATIVE_ONLY" || input.registrationPlan.domain !== input.domain || input.registrationPlan.planHash !== input.expectedRegistrationPlanHash) throw new Error("registration_pre_submit_preparation_input_invalid");
  return { ...input, domain: input.domain.toLowerCase() };
}
function allocationLineage(allocation: RegistrationMailboxAllocation) { return { ownerIdentity: allocation.ownerIdentity, leaseId: allocation.leaseId, receiptId: allocation.receiptId }; }
function currentAllocation(lease: any, input: ReturnType<typeof assertInput>): RegistrationMailboxAllocation {
  const receipt = lease.receipt;
  if (!receipt || receipt.schemaVersion !== REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION || receipt.ownerIdentity !== lease.ownerIdentity || receipt.domain !== input.domain || receipt.siteId !== lease.siteId || receipt.registrationPlanHash !== input.expectedRegistrationPlanHash || receipt.emailAccountId !== lease.emailAccountId || receipt.leaseId !== lease.id || receipt.selectionPolicyRevision !== REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION || !Number.isInteger(receipt.selectionRank) || registrationMailboxAllocationReceiptHash(receipt) !== receipt.allocationHash) throw new Error("registration_pre_submit_preparation_allocation_lineage_invalid");
  return freeze({ ownerIdentity: lease.ownerIdentity, leaseId: lease.id, receiptId: receipt.id, allocationHash: receipt.allocationHash, status: lease.status, expiresAt: lease.expiresAt.toISOString(), emailAccountId: lease.emailAccountId, selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, mailBrokerReservationCreated: false, accountRowCreated: false, passwordSecretProvisioningRequired: true, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false });
}
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
