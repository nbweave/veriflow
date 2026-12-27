import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlatformRegistrationFieldValueProvisioningService } from "./platform-registration-field-value-provisioning.service";

const original = process.env.SECRETS_DIR, input = { domain: "directory-fixture-a.example", planHash: "a".repeat(64), bindingHash: "b".repeat(64), owner: "registration_owner_1", leaseId: "lease-1", receiptId: "receipt-1", receiptHash: "c".repeat(64), emailAccountId: "mailbox-1", asOf: "2026-08-08T20:10:00.000Z" };
afterEach(() => { if (original === undefined) delete process.env.SECRETS_DIR; else process.env.SECRETS_DIR = original; });
function harness(enabled = true) { const prisma: any = { registrationMailboxLease: { findUnique: vi.fn(async () => ({ domain: input.domain, registrationPlanHash: input.planHash, ownerIdentity: input.owner, emailAccountId: input.emailAccountId, siteId: "site-1", status: "active", expiresAt: new Date("2026-08-08T21:10:00.000Z"), receipt: { id: input.receiptId, allocationHash: input.receiptHash } })) } }; return { prisma, service: new PlatformRegistrationFieldValueProvisioningService(prisma, { enabled: vi.fn(() => enabled) } as never) }; }

describe("registration field value provisioning", () => {
  it("hard-stops before the lease lookup when disabled", async () => { const { service, prisma } = harness(false); await expect(service.provision(input)).rejects.toThrow("registration_field_provisioning_disabled"); expect(prisma.registrationMailboxLease.findUnique).not.toHaveBeenCalled(); });
  it("provisions for a separately validated current claim while the legacy gate is disabled", async () => {
    process.env.SECRETS_DIR = await mkdtemp(join(tmpdir(), "veriflow-current-claim-provisioning-"));
    await expect(harness(false).service.provisionForCurrentClaim(input)).resolves.toMatchObject({ loginIdentifierReady: true, passwordReady: true });
  });
  it("creates and replays a deep-frozen opaque bundle without an account row or reservation", async () => {
    process.env.SECRETS_DIR = await mkdtemp(join(tmpdir(), "veriflow-field-provisioning-")); const { service } = harness(); const first = await service.provision(input), second = await service.provision({ ...input, asOf: "2026-08-08T20:11:00.000Z" });
    expect(first.provisioningHash).toBe(second.provisioningHash); expect(first.fieldBindings[2]?.secretRef).toBe(first.fieldBindings[3]?.secretRef); expect(JSON.stringify(first)).not.toMatch(/Aa1!|site_account_password/); expect(first).toMatchObject({ loginIdentifierReady: true, passwordReady: true, passwordConfirmationSameSecret: true, siteAccountCredentialCreated: false, mailBrokerReservationCreated: false, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false }); expect(Object.isFrozen(first)).toBe(true);
  });
});
