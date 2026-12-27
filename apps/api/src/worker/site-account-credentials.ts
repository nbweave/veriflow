import { Prisma } from "@prisma/client";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import {
  SecretStoreError,
  provisionSiteAccountPassword,
  readSiteAccountPassword,
  secretRef
} from "../common/secret-store";
import type { PrismaService } from "../prisma/prisma.service";

const SITE_ACCOUNT_CREDENTIAL_WRITER = buildWriterStamp("site-account-credentials");

export class SiteAccountCredentialError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type SiteAccountCredentialProvisioningContext =
  | { kind: "existing_only" }
  | {
      kind: "initial_registration_probe";
      jobId: string;
      jobCreatedAt: Date;
      attempt: number;
    }
  | { kind: "password_recovery" }
  | { kind: "sprint500_registration_batch" };

export interface SiteAccountCredentialResolutionOptions {
  provisioning: SiteAccountCredentialProvisioningContext;
  forbiddenMailboxPassword?: string | null;
}

/**
 * Resolves one credential per site/mailbox account identity. The PostgreSQL
 * advisory lock serializes concurrent worker payload requests, while the
 * secret registry write happens before the database reference is committed.
 * A crash can therefore leave only an unreferenced secret, never a database
 * reference whose material was not durably written.
 */
export async function resolveSiteAccountPassword(
  prisma: PrismaService,
  binding: { siteId: string; emailAccountId: string },
  options: SiteAccountCredentialResolutionOptions
) {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`site-account:${binding.siteId}:${binding.emailAccountId}`}))`
      );
      const existing = await tx.siteAccountCredential.findFirst({
        where: { siteId: binding.siteId, emailAccountId: binding.emailAccountId },
        select: { secretRef: true }
      });
      if (existing) {
        return readSiteAccountPassword(existing.secretRef, binding, options.forbiddenMailboxPassword);
      }

      await assertProvisioningAllowed(tx, binding, options.provisioning);

      const ref = secretRef("site_account", [binding.siteId, binding.emailAccountId]);
      const password = await provisionSiteAccountPassword(ref, binding, options.forbiddenMailboxPassword);
      await tx.siteAccountCredential.create({
        data: {
          siteId: binding.siteId,
          emailAccountId: binding.emailAccountId,
          secretRef: ref,
          policyVersion: `site-account-credential/${options.provisioning.kind}`,
          ...SITE_ACCOUNT_CREDENTIAL_WRITER,
        },
        select: { id: true }
      });
      return password;
    });
  } catch (error) {
    if (error instanceof SiteAccountCredentialError) throw error;
    if (error instanceof SecretStoreError) {
      throw new SiteAccountCredentialError(error.code, error.message);
    }
    throw new SiteAccountCredentialError(
      "site_account_credential_unavailable",
      "Site-account credential could not be resolved"
    );
  }
}

async function assertProvisioningAllowed(
  tx: Prisma.TransactionClient,
  binding: { siteId: string; emailAccountId: string },
  context: SiteAccountCredentialProvisioningContext
) {
  if (context.kind === "password_recovery") return;
  if (context.kind === "sprint500_registration_batch") return;
  if (context.kind === "initial_registration_probe" && context.attempt === 1) {
    const previousProbe = await tx.job.findFirst({
      where: {
        id: { not: context.jobId },
        siteId: binding.siteId,
        emailAccountId: binding.emailAccountId,
        createdAt: { lte: context.jobCreatedAt },
        OR: [
          { purpose: "registration_probe" },
          { selectionReason: { contains: "registration_probe:" } }
        ]
      },
      select: { id: true }
    });
    if (!previousProbe) return;
  }
  throw new SiteAccountCredentialError(
    "site_account_credential_cutover_required",
    "Existing remote account requires an explicit credential cutover or password recovery"
  );
}
