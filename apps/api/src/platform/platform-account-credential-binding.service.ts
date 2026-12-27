import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";

export const ACCOUNT_CREDENTIAL_BINDING_SCHEMA_VERSION = "account-credential-binding-v1" as const;
type AuthCredentialField = { name: string; type: "text" | "email" | "password" };
type AuthBoundaryPlan = {
  status: "DECLARATIVE_ONLY";
  domain: string;
  planHash: string;
  executionAllowed: false;
  accountPrerequisite: "ACCOUNT_REQUIRED";
  loginSurface: { url: string; method: "POST"; action: string };
  credentialRequirements: { fields: AuthCredentialField[] };
};
type AuthPlanEvidenceInsufficient = { status: "AUTH_PLAN_EVIDENCE_INSUFFICIENT"; domain: string };
type AuthPlan = AuthBoundaryPlan | AuthPlanEvidenceInsufficient;
type AccountStatus = "ACCOUNT_CONFIRMED_AVAILABLE" | "ACCOUNT_AVAILABLE_UNCONFIRMED" | "ACCOUNT_NOT_FOUND" | "ACCOUNT_DISABLED" | "ACCOUNT_DOMAIN_MISMATCH" | "MULTIPLE_ACCOUNT_SELECTION_REQUIRED";
type CredentialStatus = "CREDENTIAL_AVAILABLE" | "CREDENTIAL_METADATA_MISSING" | "CREDENTIAL_SCHEMA_MISMATCH" | "CREDENTIAL_NOT_EVALUATED";
type FieldBinding = { formField: string; formType: "email" | "password"; source: "EMAIL_ACCOUNT_ADDRESS" | "SITE_ACCOUNT_PASSWORD_SECRET"; credentialRecordId: string; opaqueReference: string };

export type AccountCredentialBindingInput = {
  domain: string;
  authPlan: AuthPlan;
  expectedAuthPlanHash: string;
  loginSurface: { url: string; method: "POST"; action: string };
  requiredCredentialFields: Array<{ name: string; type: "text" | "email" | "password" }>;
  asOf: string;
  accountId?: string;
};

export type AccountCredentialBindingDecision = {
  schemaVersion: typeof ACCOUNT_CREDENTIAL_BINDING_SCHEMA_VERSION;
  domain: string;
  authPlanHash: string;
  accountStatus: AccountStatus;
  credentialStatus: CredentialStatus;
  accountId: string | null;
  credentialRecordId: string | null;
  fieldBindings: FieldBinding[];
  accountConfirmed: boolean;
  domainMatched: boolean;
  approvalRequired: true;
  approvalCandidateCount: number;
  approvalSatisfied: false;
  bindingReady: boolean;
  executionEligible: false;
  reasonCodes: string[];
  bindingHash: string;
};

/** Metadata-only account binding. Secret material is intentionally unavailable here. */
@Injectable()
export class PlatformAccountCredentialBindingService {
  constructor(private readonly prisma: PrismaService) {}

  async decide(input: AccountCredentialBindingInput): Promise<AccountCredentialBindingDecision> {
    const plan = assertInput(input);
    if (plan.status !== "DECLARATIVE_ONLY") return result({ domain: input.domain, authPlanHash: input.expectedAuthPlanHash, accountStatus: "ACCOUNT_NOT_FOUND", credentialStatus: "CREDENTIAL_NOT_EVALUATED", accountId: null, credentialRecordId: null, fieldBindings: [], accountConfirmed: false, domainMatched: false, approvalCandidateCount: 0, bindingReady: false, reasonCodes: ["AUTH_PLAN_EVIDENCE_INSUFFICIENT"] });

    const account = input.accountId
      ? await this.prisma.siteAccountCredential.findUnique({ where: { id: input.accountId }, include: { site: { select: { domain: true } }, emailAccount: { select: { id: true, status: true, secretRef: true } } } })
      : await uniqueDomainAccount(this.prisma, input.domain);
    if (account === null) return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_NOT_FOUND", credentialStatus: "CREDENTIAL_NOT_EVALUATED", accountId: null, credentialRecordId: null, fieldBindings: [], accountConfirmed: false, domainMatched: true, approvalCandidateCount: 0, bindingReady: false, reasonCodes: ["ACCOUNT_REQUIRED"] });
    if (account === "multiple") return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "MULTIPLE_ACCOUNT_SELECTION_REQUIRED", credentialStatus: "CREDENTIAL_NOT_EVALUATED", accountId: null, credentialRecordId: null, fieldBindings: [], accountConfirmed: false, domainMatched: true, approvalCandidateCount: 0, bindingReady: false, reasonCodes: ["EXPLICIT_ACCOUNT_SELECTION_REQUIRED"] });
    if (account.site.domain !== input.domain) return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_DOMAIN_MISMATCH", credentialStatus: "CREDENTIAL_NOT_EVALUATED", accountId: account.id, credentialRecordId: account.id, fieldBindings: [], accountConfirmed: false, domainMatched: false, approvalCandidateCount: 0, bindingReady: false, reasonCodes: ["ACCOUNT_DOMAIN_MISMATCH"] });

    const approvalCandidateCount = await this.prisma.productionCleanLoginApproval.count({ where: { siteAccountCredentialId: account.id, allowedStage: "clean_login", status: "APPROVED_NOT_STARTED", consumedAt: null, revokedAt: null, expiresAt: { gt: new Date(input.asOf) } } });
    const accountConfirmed = account.status === "confirmed" && Boolean(account.confirmedAt);
    const emailAccount = account.emailAccount;
    if (!emailAccount) return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_CONFIRMED_AVAILABLE", credentialStatus: "CREDENTIAL_METADATA_MISSING", accountId: account.id, credentialRecordId: account.id, fieldBindings: [], accountConfirmed, domainMatched: true, approvalCandidateCount, bindingReady: false, reasonCodes: ["LOGIN_IDENTIFIER_METADATA_REQUIRED", "SEPARATE_APPROVAL_REQUIRED"] });
    if (emailAccount.status === "disabled") return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_DISABLED", credentialStatus: "CREDENTIAL_NOT_EVALUATED", accountId: account.id, credentialRecordId: account.id, fieldBindings: [], accountConfirmed: false, domainMatched: true, approvalCandidateCount, bindingReady: false, reasonCodes: ["ACCOUNT_DISABLED", "SEPARATE_APPROVAL_REQUIRED"] });
    if (!accountConfirmed) return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_AVAILABLE_UNCONFIRMED", credentialStatus: "CREDENTIAL_NOT_EVALUATED", accountId: account.id, credentialRecordId: account.id, fieldBindings: [], accountConfirmed: false, domainMatched: true, approvalCandidateCount, bindingReady: false, reasonCodes: ["ACCOUNT_CONFIRMATION_REQUIRED", "SEPARATE_APPROVAL_REQUIRED"] });
    if (!account.secretRef || !emailAccount.secretRef) return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_CONFIRMED_AVAILABLE", credentialStatus: "CREDENTIAL_METADATA_MISSING", accountId: account.id, credentialRecordId: account.id, fieldBindings: [], accountConfirmed: true, domainMatched: true, approvalCandidateCount, bindingReady: false, reasonCodes: ["CREDENTIAL_SECRET_REFERENCE_REQUIRED", "SEPARATE_APPROVAL_REQUIRED"] });

    const bindings = fieldBindings(plan, { id: account.id, secretRef: account.secretRef, emailAccount });
    if (!bindings) return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_CONFIRMED_AVAILABLE", credentialStatus: "CREDENTIAL_SCHEMA_MISMATCH", accountId: account.id, credentialRecordId: account.id, fieldBindings: [], accountConfirmed: true, domainMatched: true, approvalCandidateCount, bindingReady: false, reasonCodes: ["LOGIN_IDENTIFIER_METADATA_REQUIRED", "SEPARATE_APPROVAL_REQUIRED"] });
    return result({ domain: input.domain, authPlanHash: plan.planHash, accountStatus: "ACCOUNT_CONFIRMED_AVAILABLE", credentialStatus: "CREDENTIAL_AVAILABLE", accountId: account.id, credentialRecordId: account.id, fieldBindings: bindings, accountConfirmed: true, domainMatched: true, approvalCandidateCount, bindingReady: true, reasonCodes: ["SEPARATE_APPROVAL_REQUIRED"] });
  }
}

async function uniqueDomainAccount(prisma: PrismaService, domain: string) {
  const site = await prisma.site.findUnique({ where: { domain }, select: { accountCredentials: { include: { site: { select: { domain: true } }, emailAccount: { select: { id: true, status: true, secretRef: true } } } } } });
  if (!site?.accountCredentials.length) return null;
  return site.accountCredentials.length === 1 ? site.accountCredentials[0]! : "multiple" as const;
}

function assertInput(input: AccountCredentialBindingInput) {
  if (!input || !domain(input.domain) || !iso(input.asOf) || !hash(input.expectedAuthPlanHash) || !input.authPlan || input.authPlan.domain !== input.domain) throw new Error("account_credential_binding_input_invalid");
  const plan = input.authPlan;
  if (plan.status !== "DECLARATIVE_ONLY") return plan;
  const { planHash, ...canonical } = plan;
  if (planHash !== input.expectedAuthPlanHash || digest(canonical) !== planHash || plan.executionAllowed !== false || plan.accountPrerequisite !== "ACCOUNT_REQUIRED"
    || plan.loginSurface.url !== input.loginSurface.url || plan.loginSurface.method !== input.loginSurface.method || plan.loginSurface.action !== input.loginSurface.action
    || stableSerialize(plan.credentialRequirements.fields) !== stableSerialize(input.requiredCredentialFields)) throw new Error("account_credential_binding_auth_plan_mismatch");
  return plan;
}

function fieldBindings(plan: AuthBoundaryPlan, account: { id: string; secretRef: string; emailAccount: { id: string; secretRef: string | null } }): FieldBinding[] | null {
  const identifier = plan.credentialRequirements.fields.find((field) => field.type !== "password");
  const password = plan.credentialRequirements.fields.find((field) => field.type === "password");
  // SiteAccountCredential records only prove the mailbox address, not a username for a text control.
  if (!identifier || identifier.type !== "email" || !password || !account.emailAccount.secretRef) return null;
  return [{ formField: identifier.name, formType: "email", source: "EMAIL_ACCOUNT_ADDRESS", credentialRecordId: account.id, opaqueReference: `email-account:${account.emailAccount.id}` }, { formField: password.name, formType: "password", source: "SITE_ACCOUNT_PASSWORD_SECRET", credentialRecordId: account.id, opaqueReference: account.secretRef }];
}

function result(value: Omit<AccountCredentialBindingDecision, "schemaVersion" | "approvalRequired" | "approvalSatisfied" | "executionEligible" | "bindingHash">): AccountCredentialBindingDecision {
  const canonical = { schemaVersion: ACCOUNT_CREDENTIAL_BINDING_SCHEMA_VERSION, ...value, fieldBindings: [...value.fieldBindings].sort((left, right) => left.formField.localeCompare(right.formField)), reasonCodes: [...new Set(value.reasonCodes)].sort((left, right) => left.localeCompare(right)), approvalRequired: true as const, approvalSatisfied: false as const, executionEligible: false as const };
  return freeze({ ...canonical, bindingHash: digest(canonical) });
}
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function iso(value: unknown) { return typeof value === "string" && !Number.isNaN(Date.parse(value)); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
