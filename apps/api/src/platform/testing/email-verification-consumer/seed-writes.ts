import type { Prisma, RegistrationMailboxAllocationReceipt, RegistrationMailboxLease, SiteAccountCredential, SitePermissionEvidence } from "@prisma/client";

/**
 * Seed writes to models that the M1 writer-ownership guard registers (apps/api/src/common/m1-writer-ownership.ts,
 * RELEVANT_PRISMA_WRITE_MODELS). That guard treats every non-test .ts file under apps/api/src as a production writer, so
 * these test-only writes stay lexically in the W3C test files, which the guard excludes by design; the helpers in this
 * folder only build the rows and call back. Nothing here is registered, and no registry or guard is changed.
 */
export type RelevantSeedWrites = Readonly<{
  sitePermissionEvidence(data: Prisma.SitePermissionEvidenceUncheckedCreateInput): Promise<SitePermissionEvidence>;
  registrationMailboxLease(data: Prisma.RegistrationMailboxLeaseUncheckedCreateInput): Promise<RegistrationMailboxLease>;
  registrationMailboxAllocationReceipt(data: Prisma.RegistrationMailboxAllocationReceiptUncheckedCreateInput): Promise<RegistrationMailboxAllocationReceipt>;
  siteAccountCredential(data: Prisma.SiteAccountCredentialUncheckedCreateInput): Promise<SiteAccountCredential>;
}>;
