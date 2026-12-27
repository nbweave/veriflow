import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { PlatformRegistrationAccountMailboxBindingService } from "./platform-registration-account-mailbox-binding.service";

const digest = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");
const now = "2026-08-08T00:00:00.000Z";

function plan(changed = false, passwordConfirmationRequired = true): any {
  const value: any = { schemaVersion: "registration-boundary-plan-v1", status: "DECLARATIVE_ONLY", domain: "directory-fixture-a.example", authorityStateHash: "a".repeat(64), snapshotHash: "b".repeat(64), registrationFormIdentity: {}, registrationSurface: {}, requiredFields: [], optionalFields: [field("EMAIL", "EMAIL"), field("LOGIN", "LOGIN_IDENTIFIER"), field("PASSWORD", "PASSWORD"), ...(passwordConfirmationRequired ? [field("PASSWORDC", "PASSWORD_CONFIRMATION")] : []), field("CAPTCHA", "CAPTCHA"), ...(changed ? [field("LANGUAGE", "SELECT")] : [])], mailboxRequirement: { status: "MAILBOX_REQUIRED" }, secretRequirements: ["PASSWORD_SECRET_REQUIRED", ...(passwordConfirmationRequired ? ["PASSWORD_CONFIRMATION_SAME_VALUE"] : [])], captchaRequirement: {}, consentRequirements: [], mutationBoundary: { separateApprovalRequired: true }, postSubmitEvidenceRequirements: [], verificationRequirement: "VERIFICATION_POSSIBLE", identifierBindingRequirement: {}, confirmationReceiptRequirement: {}, accountLifecycle: {}, executionAllowed: false };
  value.planHash = digest(value); return value;
}
function field(name: string, role: string) { return { name, id: null, type: role.includes("PASSWORD") ? "password" : "text", role, required: false, controlIndex: 0, evidenceReferenceIds: ["evidence:x"] }; }
function mailbox(id = "mailbox-1", notes = "sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T23:00:00.000Z") { return { id, status: "available", secretRef: "email_ref", notes, siteAccounts: [], resourceLeases: [] }; }
function harness(rows: any[] = [mailbox()], accounts: any[] = []) { const prisma: any = { site: { findUnique: vi.fn(async () => ({ id: "site-1", accountCredentials: accounts })) }, emailAccount: { findMany: vi.fn(async () => rows) } }; return { service: new PlatformRegistrationAccountMailboxBindingService(prisma), prisma }; }
function input(value = plan(), emailAccountId?: string, expectedAllocation?: { ownerIdentity: string; leaseId: string; receiptId: string }) { return { domain: "directory-fixture-a.example", registrationPlan: value, expectedRegistrationPlanHash: value.planHash, asOf: now, ...(emailAccountId ? { emailAccountId } : {}), ...(expectedAllocation ? { expectedAllocation } : {}) }; }
function retryAccount(value = plan()) { return { id: "retry-account", emailAccountId: "mailbox-1", status: "allocated", confirmedAt: null, firstSubmittedAt: null, mutationIntentId: null, sourceLane: "VNEXT", registrationPlanHash: value.planHash, registrationOwnerIdentity: "owner-1", registrationLeaseId: "lease-1", registrationReceiptId: "receipt-1" }; }

describe("registration account mailbox binding", () => {
  it("binds one explicit fresh mailbox without a write, secret read, or value guessing", async () => {
    const { service, prisma } = harness(); const result = await service.bind(input(plan(), "mailbox-1"));
    expect(result).toMatchObject({ status: "BINDING_READY", mailbox: { emailAccountId: "mailbox-1", reservationRequired: true }, account: { allocationStatus: "PROSPECTIVE_ALLOCATION_READY", existingLegacyConflict: false }, secretProvisioning: { passwordSecretRefReady: false, provisioningRequired: true, status: "PASSWORD_SECRET_PROVISIONING_REQUIRED" }, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false });
    expect(result.fieldBindings.emailControl?.name).toBe("EMAIL"); expect(result.fieldBindings.loginIdentifierControl?.name).toBe("LOGIN"); expect(result.fieldBindings.emailControl?.name).not.toBe(result.fieldBindings.loginIdentifierControl?.name); expect(Object.isFrozen(result)).toBe(true); expect(prisma.site.findUnique).toHaveBeenCalledOnce(); expect(prisma.emailAccount.findMany).toHaveBeenCalledOnce();
  });
  it("binds a registration form that does not require password confirmation", async () => {
    const value = plan(false, false);
    await expect(harness().service.bind(input(value, "mailbox-1"))).resolves.toMatchObject({
      status: "BINDING_READY",
      fieldBindings: { passwordControl: { name: "PASSWORD" }, passwordConfirmationControl: null },
    });
  });
  it("fails closed for no mailbox, ambiguous selection, and legacy pair conflict", async () => {
    expect((await harness([]).service.bind(input())).status).toBe("NO_ELIGIBLE_MAILBOX");
    expect((await harness([mailbox("a"), mailbox("b")]).service.bind(input())).status).toBe("MULTIPLE_MAILBOX_SELECTION_REQUIRED");
    const result = await harness([mailbox("legacy")], [{ id: "legacy-account", emailAccountId: "legacy", status: "submitted" }]).service.bind(input(plan(), "legacy"));
    expect(result).toMatchObject({ status: "LEGACY_ACCOUNT_CONFLICT", account: { existingLegacyConflict: true } });
  });
  it("allows only the exact unsubmitted VNext allocation lineage to retry", async () => {
    const value = plan(), allocation = { ownerIdentity: "owner-1", leaseId: "lease-1", receiptId: "receipt-1" };
    const allocatedMailbox = { ...mailbox(), siteAccounts: [{ siteId: "site-1" }] };
    await expect(harness([allocatedMailbox], [retryAccount(value)]).service.bind(input(value, "mailbox-1", allocation))).resolves.toMatchObject({ status: "BINDING_READY", account: { existingLegacyConflict: false } });
    for (const changed of [
      { registrationLeaseId: "other-lease" }, { sourceLane: "LEGACY" }, { status: "submitted", firstSubmittedAt: new Date(now) }, { confirmedAt: new Date(now) }, { mutationIntentId: "mutation-1" },
    ]) {
      await expect(harness([allocatedMailbox], [{ ...retryAccount(value), ...changed }]).service.bind(input(value, "mailbox-1", allocation))).resolves.toMatchObject({ status: "NO_ELIGIBLE_MAILBOX" });
    }
  });
  it("is deterministic and changes with the selected mailbox or immutable plan", async () => {
    const first = await harness([mailbox("a")]).service.bind(input(plan(), "a")); const second = await harness([mailbox("a")]).service.bind(input(plan(), "a")); const otherMailbox = await harness([mailbox("b")]).service.bind(input(plan(), "b")); const changedPlan = await harness([mailbox("a")]).service.bind(input(plan(true), "a"));
    expect(first).toEqual(second); expect(first.bindingHash).not.toBe(otherMailbox.bindingHash); expect(first.bindingHash).not.toBe(changedPlan.bindingHash);
  });
});
