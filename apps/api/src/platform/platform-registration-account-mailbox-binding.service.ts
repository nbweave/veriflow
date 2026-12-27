import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ResourceLeaseStatus } from "@prisma/client";
import { secretRef } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { emailImapAccountHealthFresh, MAILBOX_HEALTH_SELECT, type MailboxHealthProjection } from "./platform-registration-resource-allocator.service";
import type { RegistrationBoundaryPlan, RegistrationPlanEvidenceInsufficient } from "./platform-registration-boundary-planner.service";

export const REGISTRATION_ACCOUNT_MAILBOX_BINDING_SCHEMA_VERSION = "registration-account-mailbox-binding-v1" as const;
type Plan = RegistrationBoundaryPlan | RegistrationPlanEvidenceInsufficient;
type BindingStatus = "BINDING_READY" | "NO_ELIGIBLE_MAILBOX" | "MULTIPLE_MAILBOX_SELECTION_REQUIRED" | "LEGACY_ACCOUNT_CONFLICT" | "REGISTRATION_BINDING_BLOCKED";
type Field = { name: string; id: string | null; type: string; role: string; controlIndex: number; evidenceReferenceIds: string[] };

export type RegistrationAccountMailboxBindingInput = {
  domain: string; registrationPlan: Plan; expectedRegistrationPlanHash: string; asOf: string; emailAccountId?: string;
  expectedAllocation?: { ownerIdentity: string; leaseId: string; receiptId: string };
};
export type RegistrationAccountMailboxBinding = {
  schemaVersion: typeof REGISTRATION_ACCOUNT_MAILBOX_BINDING_SCHEMA_VERSION; status: BindingStatus; domain: string; registrationPlanHash: string;
  mailbox: { emailAccountId: string | null; eligibilityStatus: "ELIGIBLE_FRESH" | "NO_ELIGIBLE_MAILBOX" | "MULTIPLE_MAILBOX_SELECTION_REQUIRED" | "INELIGIBLE"; reservationRequired: boolean };
  account: { allocationStatus: "PROSPECTIVE_ALLOCATION_READY" | "ALLOCATION_UNAVAILABLE"; accountAllocationIdentity: string | null; existingLegacyConflict: boolean };
  fieldBindings: { emailControl: Field | null; loginIdentifierControl: Field | null; passwordControl: Field | null; passwordConfirmationControl: Field | null };
  secretProvisioning: { passwordSecretRef: string | null; passwordSecretRefReady: false; provisioningRequired: boolean; status: "PASSWORD_SECRET_PROVISIONING_REQUIRED" | "NOT_REQUIRED" };
  identifierReceiptRequired: true; confirmationReceiptRequired: true; captchaCapabilityReady: false; approvalRequired: true; approvalSatisfied: false; executionEligible: false; reasonCodes: string[]; bindingHash: string;
};

/** Metadata-only binding. It deliberately never allocates a mailbox, account row, or secret. */
@Injectable()
export class PlatformRegistrationAccountMailboxBindingService {
  constructor(private readonly prisma: PrismaService) {}

  async bind(input: RegistrationAccountMailboxBindingInput): Promise<RegistrationAccountMailboxBinding> {
    const plan = assertPlan(input);
    const unavailable = (status: BindingStatus, reason: string, mailboxStatus: RegistrationAccountMailboxBinding["mailbox"]["eligibilityStatus"], conflict = false) => result({ status, domain: input.domain, registrationPlanHash: input.expectedRegistrationPlanHash, mailbox: { emailAccountId: null, eligibilityStatus: mailboxStatus, reservationRequired: plan.status === "DECLARATIVE_ONLY" && plan.mailboxRequirement.status === "MAILBOX_REQUIRED" }, account: { allocationStatus: "ALLOCATION_UNAVAILABLE", accountAllocationIdentity: null, existingLegacyConflict: conflict }, fieldBindings: controls(plan), secretProvisioning: noSecret(plan), reasonCodes: [reason] });
    if (plan.status !== "DECLARATIVE_ONLY") return unavailable("REGISTRATION_BINDING_BLOCKED", "REGISTRATION_PLAN_EVIDENCE_INSUFFICIENT", "INELIGIBLE");
    const fields = controls(plan);
    const passwordConfirmationRequired = plan.secretRequirements.includes("PASSWORD_CONFIRMATION_SAME_VALUE");
    if (!fields.emailControl || !fields.passwordControl || passwordConfirmationRequired && !fields.passwordConfirmationControl || plan.mailboxRequirement.status !== "MAILBOX_REQUIRED") return unavailable("REGISTRATION_BINDING_BLOCKED", "REGISTRATION_FIELD_BINDING_INCOMPLETE", "INELIGIBLE");
    const site = await this.prisma.site.findUnique({ where: { domain: input.domain }, select: { id: true, accountCredentials: { select: { id: true, emailAccountId: true, status: true, confirmedAt: true, firstSubmittedAt: true, mutationIntentId: true, sourceLane: true, registrationPlanHash: true, registrationOwnerIdentity: true, registrationLeaseId: true, registrationReceiptId: true } } } });
    if (!site) return unavailable("REGISTRATION_BINDING_BLOCKED", "SITE_NOT_FOUND", "INELIGIBLE");
    const candidates = input.emailAccountId
      ? await this.prisma.emailAccount.findMany({ where: { id: input.emailAccountId }, select: mailboxSelection(site.id), take: 1 })
      : await this.prisma.emailAccount.findMany({ where: eligibleWhere(input.asOf, site.id), select: mailboxSelection(site.id), take: 2, orderBy: { id: "asc" } });
    const eligible = candidates.filter((mailbox) => fresh(mailbox, input.asOf) || ownedRetryMailbox(mailbox, site.accountCredentials, input));
    if (!eligible.length) return unavailable("NO_ELIGIBLE_MAILBOX", "NO_FRESH_MAILBOX_AVAILABLE", "NO_ELIGIBLE_MAILBOX");
    if (!input.emailAccountId && eligible.length !== 1) return unavailable("MULTIPLE_MAILBOX_SELECTION_REQUIRED", "EXPLICIT_MAILBOX_SELECTION_REQUIRED", "MULTIPLE_MAILBOX_SELECTION_REQUIRED");
    const mailbox = eligible[0]!;
    const collidingAccounts = site.accountCredentials.filter((account) => account.emailAccountId === mailbox.id);
    if (collidingAccounts.length && (collidingAccounts.length !== 1 || !ownedRetry(collidingAccounts[0]!, input))) return unavailable("LEGACY_ACCOUNT_CONFLICT", "FRESH_ACCOUNT_ALLOCATION_BLOCKED_BY_LEGACY_STATE", "INELIGIBLE", true);
    const allocationIdentity = `registration_allocation_${digest({ domain: input.domain, registrationPlanHash: plan.planHash, siteId: site.id, emailAccountId: mailbox.id })}`;
    return result({ status: "BINDING_READY", domain: input.domain, registrationPlanHash: plan.planHash, mailbox: { emailAccountId: mailbox.id, eligibilityStatus: "ELIGIBLE_FRESH", reservationRequired: true }, account: { allocationStatus: "PROSPECTIVE_ALLOCATION_READY", accountAllocationIdentity: allocationIdentity, existingLegacyConflict: false }, fieldBindings: fields, secretProvisioning: { passwordSecretRef: secretRef("site_account", [site.id, mailbox.id]), passwordSecretRefReady: false, provisioningRequired: true, status: "PASSWORD_SECRET_PROVISIONING_REQUIRED" }, reasonCodes: ["MAILBOX_RESERVATION_REQUIRED_BEFORE_SUBMIT", "IDENTIFIER_BINDING_RECEIPT_REQUIRED", "IMMUTABLE_CONFIRMATION_RECEIPT_REQUIRED", "CAPTCHA_CAPABILITY_UNAVAILABLE", "SEPARATE_APPROVAL_REQUIRED"] });
  }
}

function ownedRetry(account: {
  status: string; confirmedAt: Date | null; firstSubmittedAt: Date | null; mutationIntentId: string | null; sourceLane: string;
  registrationPlanHash: string | null; registrationOwnerIdentity: string | null; registrationLeaseId: string | null; registrationReceiptId: string | null;
}, input: RegistrationAccountMailboxBindingInput) {
  const allocation = input.expectedAllocation;
  return Boolean(allocation
    && account.status === "allocated" && !account.confirmedAt && !account.firstSubmittedAt && !account.mutationIntentId && account.sourceLane === "VNEXT"
    && account.registrationPlanHash === input.expectedRegistrationPlanHash
    && account.registrationOwnerIdentity === allocation.ownerIdentity
    && account.registrationLeaseId === allocation.leaseId
    && account.registrationReceiptId === allocation.receiptId);
}

function ownedRetryMailbox(mailbox: { id: string; status: string; secretRef: string | null; notes?: string | null; siteAccounts: Array<unknown>; resourceLeases: Array<{ expiresAt: Date }> }, accounts: Array<Parameters<typeof ownedRetry>[0] & { emailAccountId: string | null }>, input: RegistrationAccountMailboxBindingInput) {
  const matches = accounts.filter((account) => account.emailAccountId === mailbox.id);
  return mailbox.status === "available" && Boolean(mailbox.secretRef) && emailImapAccountHealthFresh(mailbox, input.asOf) && mailbox.siteAccounts.length === 1 && matches.length === 1
    && mailbox.resourceLeases.every((lease) => lease.expiresAt <= new Date(input.asOf)) && ownedRetry(matches[0]!, input);
}

function eligibleWhere(asOf: string, siteId: string) { return { status: "available" as const, secretRef: { not: null }, OR: [{ imapHealthStatus: "READY" }, { imapHealthStatus: null, notes: { contains: "sprint500_imap_preflight:ok:login_ok" } }], siteAccounts: { none: { siteId } }, resourceLeases: { none: { status: ResourceLeaseStatus.active, releasedAt: null, expiresAt: { gt: new Date(asOf) } } } }; }
function mailboxSelection(siteId: string) { return { id: true, status: true, ...MAILBOX_HEALTH_SELECT, notes: true, siteAccounts: { where: { siteId }, select: { siteId: true } }, resourceLeases: { where: { status: ResourceLeaseStatus.active, releasedAt: null }, select: { expiresAt: true } } }; }
function fresh(mailbox: MailboxHealthProjection & { status: string; secretRef: string | null; notes?: string | null; siteAccounts: Array<unknown>; resourceLeases: Array<{ expiresAt: Date }> }, asOf: string) { return mailbox.status === "available" && Boolean(mailbox.secretRef) && emailImapAccountHealthFresh(mailbox, asOf) && mailbox.siteAccounts.length === 0 && mailbox.resourceLeases.every((lease) => lease.expiresAt <= new Date(asOf)); }
function assertPlan(input: RegistrationAccountMailboxBindingInput): Plan {
  if (!input || !domain(input.domain) || !hash(input.expectedRegistrationPlanHash) || !iso(input.asOf) || !input.registrationPlan || input.registrationPlan.domain !== input.domain) throw new Error("registration_account_mailbox_binding_input_invalid");
  const plan = input.registrationPlan;
  if (plan.status !== "DECLARATIVE_ONLY") return plan;
  const { planHash, ...canonical } = plan;
  if (planHash !== input.expectedRegistrationPlanHash || digest(canonical) !== planHash || plan.executionAllowed !== false || plan.mutationBoundary.separateApprovalRequired !== true) throw new Error("registration_account_mailbox_binding_plan_mismatch");
  return plan;
}
function controls(plan: Plan): RegistrationAccountMailboxBinding["fieldBindings"] {
  if (plan.status !== "DECLARATIVE_ONLY") return { emailControl: null, loginIdentifierControl: null, passwordControl: null, passwordConfirmationControl: null };
  const fields = [...plan.requiredFields, ...plan.optionalFields] as Field[];
  const pick = (role: string) => fields.find((field) => field.role === role) ?? null;
  return { emailControl: pick("EMAIL"), loginIdentifierControl: pick("LOGIN_IDENTIFIER"), passwordControl: pick("PASSWORD"), passwordConfirmationControl: pick("PASSWORD_CONFIRMATION") };
}
function noSecret(plan: Plan): RegistrationAccountMailboxBinding["secretProvisioning"] { return { passwordSecretRef: null, passwordSecretRefReady: false, provisioningRequired: plan.status === "DECLARATIVE_ONLY" && plan.secretRequirements.includes("PASSWORD_SECRET_REQUIRED"), status: plan.status === "DECLARATIVE_ONLY" && plan.secretRequirements.includes("PASSWORD_SECRET_REQUIRED") ? "PASSWORD_SECRET_PROVISIONING_REQUIRED" : "NOT_REQUIRED" }; }
function result(value: Omit<RegistrationAccountMailboxBinding, "schemaVersion" | "identifierReceiptRequired" | "confirmationReceiptRequired" | "captchaCapabilityReady" | "approvalRequired" | "approvalSatisfied" | "executionEligible" | "bindingHash">): RegistrationAccountMailboxBinding { const canonical = { schemaVersion: REGISTRATION_ACCOUNT_MAILBOX_BINDING_SCHEMA_VERSION, ...value, reasonCodes: [...new Set(value.reasonCodes)].sort(), identifierReceiptRequired: true as const, confirmationReceiptRequired: true as const, captchaCapabilityReady: false as const, approvalRequired: true as const, approvalSatisfied: false as const, executionEligible: false as const }; return freeze({ ...canonical, bindingHash: digest(canonical) }); }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function iso(value: string) { return !Number.isNaN(Date.parse(value)); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
