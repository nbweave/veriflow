import type { EmailStatus, PrismaClient } from "@prisma/client";
import { secretRef, upsertSecret } from "../common/secret-store";

export interface ParsedEmail {
  email: string;
  password?: string;
  provider: string;
}

export interface EmailImportResult {
  imported: number;
  created: number;
  updated: number;
  rejected: Array<{ line: number; reason: string }>;
}

export type EmailImportPrisma = Pick<PrismaClient, "emailAccount">;

export interface EmailImportOptions {
  content: string;
  sourceFile: string;
  notes?: string;
  statusOnUpdate?: EmailStatus;
}

const DEFAULT_NOTES = "Imported from legacy email file";

export async function importEmailAccountsFromText(prisma: EmailImportPrisma, options: EmailImportOptions): Promise<EmailImportResult> {
  const lines = options.content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

  const result: EmailImportResult = {
    imported: 0,
    created: 0,
    updated: 0,
    rejected: []
  };

  for (const [index, line] of lines.entries()) {
    const parsed = parseEmailLine(line);
    if (!parsed) {
      result.rejected.push({ line: index + 1, reason: "unsupported_format" });
      continue;
    }

    const existing = await prisma.emailAccount.findUnique({
      where: { email: parsed.email },
      select: { id: true }
    });
    const ref = parsed.password ? secretRef("email", [parsed.email, parsed.password]) : undefined;
    if (ref) {
      await upsertSecret("emails", ref, { email: parsed.email, password: parsed.password, provider: parsed.provider });
    }

    await prisma.emailAccount.upsert({
      where: { email: parsed.email },
      update: {
        provider: parsed.provider,
        secretRef: ref,
        sourceFile: options.sourceFile,
        notes: options.notes ?? DEFAULT_NOTES,
        ...(options.statusOnUpdate ? { status: options.statusOnUpdate, projectId: null } : {})
      },
      create: {
        email: parsed.email,
        provider: parsed.provider,
        status: "available",
        secretRef: ref,
        sourceFile: options.sourceFile,
        notes: options.notes ?? DEFAULT_NOTES
      }
    });
    result.imported += 1;
    if (existing) result.updated += 1;
    else result.created += 1;
  }

  return result;
}

export function parseEmailLine(input: string): ParsedEmail | null {
  const parts = input.split(/[;,:]/).map((part) => part.trim()).filter(Boolean);
  const email = parts.find((part) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(part));
  if (!email) return null;
  const password = parts.find((part) => part !== email);
  return {
    email: email.toLowerCase(),
    password,
    provider: email.split("@")[1].toLowerCase()
  };
}
