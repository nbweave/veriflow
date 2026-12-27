import type { PrismaClient } from "@prisma/client";
import { deleteSecret } from "../common/secret-store";
import { importEmailAccountsFromText } from "./email-importer";

export const E2E_DEV_MAILBOX_EMAIL = "veriflow-e2e-mailbox@local.test";
export const E2E_DEV_MAILBOX_PASSWORD = "local-e2e-mailbox-password";
export const E2E_DEV_MAILBOX_SOURCE = "e2e-dev-bootstrap";
export const E2E_DEV_MAILBOX_NOTES = "Created by e2e:create-test-mailbox developer bootstrap.";

export type E2eDevMailboxPrisma = Pick<PrismaClient, "emailAccount">;

export interface CreateE2eDevMailboxResult {
  status: "READY";
  created: boolean;
  availableWithSecretRef: number;
}

export interface DestroyE2eDevMailboxResult {
  status: "DESTROYED";
  deleted: boolean;
  availableWithSecretRef: number;
}

interface ExistingMailbox {
  id: string;
  sourceFile: string | null;
  notes: string | null;
  secretRef: string | null;
}

export class E2eDevBootstrapError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export async function createE2eDevTestMailbox(
  prisma: E2eDevMailboxPrisma,
  env: Record<string, string | undefined> = process.env
): Promise<CreateE2eDevMailboxResult> {
  assertE2eDevBootstrapAllowed(env);
  const existing = await findFixtureEmailAccount(prisma);
  assertFixtureEmailIsOwned(existing);

  await importEmailAccountsFromText(prisma, {
    content: `${E2E_DEV_MAILBOX_EMAIL};${E2E_DEV_MAILBOX_PASSWORD}\n`,
    sourceFile: E2E_DEV_MAILBOX_SOURCE,
    notes: E2E_DEV_MAILBOX_NOTES,
    statusOnUpdate: "available"
  });

  const availableWithSecretRef = await countAvailableFixtureMailbox(prisma);
  if (availableWithSecretRef < 1) {
    throw new E2eDevBootstrapError("mailbox_not_ready", "E2E developer mailbox was not created as available with a secretRef");
  }

  return {
    status: "READY",
    created: !existing,
    availableWithSecretRef
  };
}

export async function destroyE2eDevTestMailbox(
  prisma: E2eDevMailboxPrisma,
  env: Record<string, string | undefined> = process.env
): Promise<DestroyE2eDevMailboxResult> {
  assertE2eDevBootstrapAllowed(env);
  const existing = await findFixtureEmailAccount(prisma);
  if (!existing) {
    return { status: "DESTROYED", deleted: false, availableWithSecretRef: 0 };
  }
  assertFixtureEmailIsOwned(existing);

  await prisma.emailAccount.delete({ where: { id: existing.id } });
  if (existing.secretRef) await deleteSecret("emails", existing.secretRef);

  return {
    status: "DESTROYED",
    deleted: true,
    availableWithSecretRef: await countAvailableFixtureMailbox(prisma)
  };
}

export function formatE2eDevMailboxBootstrapOutput(result: CreateE2eDevMailboxResult | DestroyE2eDevMailboxResult) {
  return JSON.stringify(result, null, 2);
}

export function assertE2eDevBootstrapAllowed(env: Record<string, string | undefined> = process.env) {
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
  if (nodeEnv === "production") {
    throw new E2eDevBootstrapError("dev_bootstrap_disabled", "E2E developer mailbox bootstrap is disabled in production");
  }
  if (nodeEnv === "development" || env.E2E_DEV_BOOTSTRAP === "true") return;
  throw new E2eDevBootstrapError(
    "dev_bootstrap_disabled",
    "E2E developer mailbox bootstrap requires NODE_ENV=development or E2E_DEV_BOOTSTRAP=true"
  );
}

async function findFixtureEmailAccount(prisma: E2eDevMailboxPrisma): Promise<ExistingMailbox | null> {
  return prisma.emailAccount.findUnique({
    where: { email: E2E_DEV_MAILBOX_EMAIL },
    select: { id: true, sourceFile: true, notes: true, secretRef: true }
  });
}

function assertFixtureEmailIsOwned(existing: ExistingMailbox | null) {
  if (!existing) return;
  if (existing.sourceFile === E2E_DEV_MAILBOX_SOURCE && existing.notes === E2E_DEV_MAILBOX_NOTES) return;
  throw new E2eDevBootstrapError("mailbox_identity_conflict", "E2E developer mailbox email is already owned by another source");
}

function countAvailableFixtureMailbox(prisma: E2eDevMailboxPrisma) {
  return prisma.emailAccount.count({
    where: {
      email: E2E_DEV_MAILBOX_EMAIL,
      sourceFile: E2E_DEV_MAILBOX_SOURCE,
      notes: E2E_DEV_MAILBOX_NOTES,
      status: "available",
      secretRef: { not: null }
    }
  });
}
