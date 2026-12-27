import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION, REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, registrationAllocationOwnerIdentity } from "./platform-registration-mailbox-allocation.service";
import { PlatformRegistrationPreSubmitPreparationService, REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION } from "./platform-registration-pre-submit-preparation.service";

const planHash = "a".repeat(64), now = "2026-08-08T20:10:00.000Z", domain = "directory-fixture-a.example", purpose = REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION;
const digest = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");
function plan(): any { return { status: "DECLARATIVE_ONLY", domain, planHash }; }
function allocation(owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose }), leaseId = "lease-1", mailboxId = "mailbox-1") { return { ownerIdentity: owner, leaseId, receiptId: `receipt-${leaseId}`, allocationHash: receipt(owner, leaseId, mailboxId).allocationHash, status: "active", expiresAt: "2026-08-08T21:10:00.000Z", emailAccountId: mailboxId, selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, mailBrokerReservationCreated: false, accountRowCreated: false, passwordSecretProvisioningRequired: true, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false }; }
function receipt(owner: string, leaseId: string, mailboxId: string) { const canonical = { schemaVersion: REGISTRATION_MAILBOX_ALLOCATION_SCHEMA_VERSION, ownerIdentity: owner, domain, siteId: "site-1", registrationPlanHash: planHash, emailAccountId: mailboxId, leaseId, selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, selectionRank: 0 }; return { id: `receipt-${leaseId}`, ...canonical, allocationHash: digest(canonical) }; }
function lease(owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose }), expiresAt = "2026-08-08T21:10:00.000Z", leaseId = "lease-1", mailboxId = "mailbox-1") { return { id: leaseId, ownerIdentity: owner, domain, siteId: "site-1", registrationPlanHash: planHash, emailAccountId: mailboxId, status: "active", expiresAt: new Date(expiresAt), receipt: receipt(owner, leaseId, mailboxId) }; }
function binding(status = "BINDING_READY", mailboxId = "mailbox-1") { return { status, bindingHash: "b".repeat(64), mailbox: { emailAccountId: mailboxId } }; }
function provision() { return { loginIdentifierReady: true, passwordReady: true, passwordConfirmationSameSecret: true, siteAccountCredentialCreated: false, mailBrokerReservationCreated: false, executionEligible: false }; }
function harness(options: { enabled?: boolean; leases?: Record<string, any>; binding?: any; provisionError?: Error; recovery?: any } = {}) {
  const leases = options.leases ?? { [registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose })]: lease() };
  const prisma: any = { registrationMailboxLease: { findUnique: vi.fn(async ({ where }: any) => leases[where.ownerIdentity] ?? null) }, site: { findUnique: vi.fn(async () => ({ id: "site-1" })) } };
  const allocate = vi.fn(async () => ({ allocation: allocation() }));
  const allocator = { allocate, allocateForCurrentClaim: allocate };
  const recover = vi.fn(async () => options.recovery ?? ({ allocation: { allocation: allocation("recovery-owner", "lease-recovered") } }));
  const recovery = { recover, recoverForCurrentClaim: recover };
  const bindings = { bind: vi.fn(async () => options.binding ?? binding()) };
  const provisionValues = options.provisionError ? vi.fn(async () => { throw options.provisionError; }) : vi.fn(async () => provision());
  const provisioning = { provision: provisionValues, provisionForCurrentClaim: provisionValues };
  const service = new PlatformRegistrationPreSubmitPreparationService(prisma, { enabled: vi.fn(() => options.enabled ?? true) } as never, allocator as never, recovery as never, bindings as never, provisioning as never);
  return { service, prisma, allocator, recovery, bindings, provisioning };
}
function input(asOf = now) { return { domain, registrationPlan: plan(), expectedRegistrationPlanHash: planHash, expectedPreparationPolicyRevision: purpose, asOf }; }

describe("registration pre-submit preparation", () => {
  it("stops at the preparation gate before any allocation, recovery, binding, or secret write", async () => {
    const { service, prisma, allocator, recovery, bindings, provisioning } = harness({ enabled: false });
    await expect(service.prepare(input())).rejects.toThrow("registration_pre_submit_preparation_disabled");
    expect(prisma.registrationMailboxLease.findUnique).not.toHaveBeenCalled(); expect(allocator.allocate).not.toHaveBeenCalled(); expect(recovery.recover).not.toHaveBeenCalled(); expect(bindings.bind).not.toHaveBeenCalled(); expect(provisioning.provision).not.toHaveBeenCalled();
  });
  it("prepares only through current-claim collaborators when a validated fulfillment claim bypasses the legacy gate", async () => {
    const { service, allocator, recovery, provisioning } = harness({ enabled: false, leases: {} });
    await expect(service.prepareForCurrentClaim(input())).resolves.toMatchObject({ values: { emailReady: true, passwordSecretReady: true } });
    expect(allocator.allocateForCurrentClaim).toHaveBeenCalledOnce();
    expect(recovery.recoverForCurrentClaim).not.toHaveBeenCalled();
    expect(provisioning.provisionForCurrentClaim).toHaveBeenCalledOnce();
  });
  it("uses an exact active owner lease, then binds and provisions without recovery", async () => {
    const { service, allocator, recovery, bindings, provisioning } = harness(); const result = await service.prepare(input());
    expect(result).toMatchObject({ allocation: { mailboxId: "mailbox-1", leaseId: "lease-1", recoveredDuringRun: false }, binding: { status: "BINDING_READY" }, values: { loginIdentifierReady: true, emailReady: true, passwordSecretReady: true, passwordConfirmationReady: true }, unresolved: { captcha: true, approval: true, mailBrokerReservation: true }, executionEligible: false });
    expect(allocator.allocate).not.toHaveBeenCalled(); expect(recovery.recover).not.toHaveBeenCalled(); expect(bindings.bind).toHaveBeenCalledWith(expect.objectContaining({ emailAccountId: "mailbox-1", expectedAllocation: { ownerIdentity: expect.any(String), leaseId: "lease-1", receiptId: "receipt-lease-1" } })); expect(provisioning.provision).toHaveBeenCalledOnce(); expect(Object.isFrozen(result)).toBe(true);
  });
  it("follows only deterministic recovery owners, recovers an expired lease, then provisions", async () => {
    const owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose });
    const { service, recovery } = harness({ leases: { [owner]: lease(owner, "2026-08-08T20:00:00.000Z") } });
    await expect(service.prepare(input())).resolves.toMatchObject({ allocation: { leaseId: "lease-recovered", recoveredDuringRun: true } });
    expect(recovery.recover).toHaveBeenCalledWith(expect.objectContaining({ oldLeaseId: "lease-1", expectedOldOwnerIdentity: owner }));
  });
  it("follows an explicitly expired historical lease only through its deterministic recovery owner", async () => {
    const owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose });
    const old = lease(owner, "2026-08-08T20:00:00.000Z", "lease-old"); old.status = "expired";
    const recoveryPurpose = `${purpose}:registration-mailbox-lease-recovery-v1:lease-old`, successorOwner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: recoveryPurpose });
    const current = lease(successorOwner, "2026-08-08T20:00:00.000Z", "lease-current"); const { service, recovery } = harness({ leases: { [owner]: old, [successorOwner]: current } });
    await expect(service.prepare(input())).resolves.toMatchObject({ allocation: { recoveredDuringRun: true } }); expect(recovery.recover).toHaveBeenCalledWith(expect.objectContaining({ oldLeaseId: "lease-current", basePurposeRevision: recoveryPurpose }));
  });
  it("recovers an already normalized expired lease when no successor exists yet", async () => {
    const owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose });
    const old = lease(owner, "2026-08-08T20:00:00.000Z", "lease-old"); old.status = "expired";
    const { service, recovery } = harness({ leases: { [owner]: old } });
    await expect(service.prepare(input())).resolves.toMatchObject({ allocation: { leaseId: "lease-recovered", recoveredDuringRun: true } });
    expect(recovery.recover).toHaveBeenCalledWith(expect.objectContaining({ oldLeaseId: "lease-old", basePurposeRevision: purpose }));
  });
  it("uses the allocator only when the exact primary owner has no allocation", async () => {
    const { service, allocator, recovery } = harness({ leases: {} });
    await expect(service.prepare(input())).resolves.toMatchObject({ allocation: { leaseId: "lease-1", recoveredDuringRun: false } });
    expect(allocator.allocate).toHaveBeenCalledOnce(); expect(recovery.recover).not.toHaveBeenCalled();
  });
  it("scopes a fresh allocation to one fulfillment while preserving exact-run replay", async () => {
    const allocationPurposeRevision = `${purpose}:vnext:${"f".repeat(64)}`;
    const { service, allocator } = harness({ leases: {} });

    await service.prepare({ ...input(), allocationPurposeRevision });

    expect(allocator.allocate).toHaveBeenCalledWith(expect.objectContaining({ purposeRevision: allocationPurposeRevision }));
  });
  it("fails closed for corrupt receipt lineage, binding failure, and provisioning failure", async () => {
    const owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose }); const bad = lease(); bad.receipt.allocationHash = "c".repeat(64);
    const invalid = harness({ leases: { [owner]: bad } }); await expect(invalid.service.prepare(input())).rejects.toThrow("registration_pre_submit_preparation_allocation_lineage_invalid"); expect(invalid.bindings.bind).not.toHaveBeenCalled();
    const blocked = harness({ binding: binding("REGISTRATION_BINDING_BLOCKED") }); await expect(blocked.service.prepare(input())).rejects.toThrow("registration_pre_submit_preparation_binding_blocked"); expect(blocked.provisioning.provision).not.toHaveBeenCalled();
    await expect(harness({ provisionError: new Error("provisioning_failed") }).service.prepare(input())).rejects.toThrow("provisioning_failed");
  });
  it("is deterministic on replay and has no external execution collaborators", async () => {
    const { service } = harness(); const first = await service.prepare(input()); const second = await service.prepare(input("2026-08-08T20:11:00.000Z"));
    expect(first).toEqual(second); expect(Object.keys(service as any)).toEqual(expect.arrayContaining(["prisma", "flags", "allocator", "recovery", "bindings", "provisioning"]));
    expect(JSON.stringify(first)).not.toMatch(/Aa1!|site_account_password|registration_provisioning_password/);
  });
  it("read-only verification never recovers an expired prepared lease", async () => {
    const owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose }); const expired = lease(owner, "2026-08-08T20:00:00.000Z"); const { service, recovery, allocator } = harness({ leases: { [owner]: expired } });
    await expect(service.verify({ ...input(), expectedPreparationHash: "c".repeat(64) })).rejects.toThrow("registration_pre_submit_preparation_expired"); expect(recovery.recover).not.toHaveBeenCalled(); expect(allocator.allocate).not.toHaveBeenCalled();
  });
  it("read-only verification treats an already normalized lease as expired", async () => {
    const owner = registrationAllocationOwnerIdentity({ domain, registrationPlanHash: planHash, purposeRevision: purpose }); const expired = lease(owner, "2026-08-08T20:00:00.000Z"); expired.status = "expired"; const { service, recovery, allocator } = harness({ leases: { [owner]: expired } });
    await expect(service.verify({ ...input(), expectedPreparationHash: "c".repeat(64) })).rejects.toThrow("registration_pre_submit_preparation_expired"); expect(recovery.recover).not.toHaveBeenCalled(); expect(allocator.allocate).not.toHaveBeenCalled();
  });
  it("read-only current inspection never allocates, recovers, or provisions when its secret is unavailable", async () => {
    const { service, allocator, recovery, provisioning } = harness();
    await expect(service.inspect(input())).rejects.toThrow("registration_pre_submit_preparation_secret_unavailable");
    expect(allocator.allocate).not.toHaveBeenCalled(); expect(recovery.recover).not.toHaveBeenCalled(); expect(provisioning.provision).not.toHaveBeenCalled();
  });
});
