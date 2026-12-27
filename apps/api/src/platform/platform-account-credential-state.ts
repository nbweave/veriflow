export type AccountCredentialActivity = Readonly<{
  status: string;
  confirmedAt: Date | null;
  firstSubmittedAt?: Date | null;
  sourceLane?: string | null;
  mutationIntentId?: string | null;
  runId?: string | null;
  intentId?: string | null;
  registrationPlanHash?: string | null;
  registrationAuthorityPlanHash?: string | null;
  registrationBindingHash?: string | null;
  registrationOwnerIdentity?: string | null;
  registrationLeaseId?: string | null;
  registrationReceiptId?: string | null;
}>;

export function isEmptyLegacyCredentialAllocation(credential: AccountCredentialActivity) {
  return credential.status === "allocated"
    && credential.sourceLane === "LEGACY"
    && credential.confirmedAt === null
    && credential.firstSubmittedAt === null
    && credential.mutationIntentId === null
    && credential.runId === null
    && credential.intentId === null
    && credential.registrationPlanHash === null
    && (credential.registrationAuthorityPlanHash === null || credential.registrationAuthorityPlanHash === undefined)
    && credential.registrationBindingHash === null
    && credential.registrationOwnerIdentity === null
    && credential.registrationLeaseId === null
    && credential.registrationReceiptId === null;
}
