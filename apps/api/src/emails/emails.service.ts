import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { AuditService } from "../common/audit.service";
import { redactSensitiveText } from "../common/redaction";
import { PrismaService } from "../prisma/prisma.service";
import { enforceImportRowLimit, requireTextUpload } from "../common/upload-policy";
import type { UpdateEmailAccountDto } from "./email-account.dto";
import { importEmailAccountsFromText } from "./email-importer";

const EMAIL_ACCOUNT_PUBLIC_SELECT = {
  id: true,
  email: true,
  provider: true,
  status: true,
  projectId: true,
  secretRef: true,
  sourceFile: true,
  notes: true,
  createdAt: true,
  updatedAt: true
} as const;

@Injectable()
export class EmailsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService
  ) {}

  async list() {
    const accounts = await this.prisma.emailAccount.findMany({
      orderBy: [{ status: "asc" }, { provider: "asc" }, { email: "asc" }],
      select: EMAIL_ACCOUNT_PUBLIC_SELECT
    });
    return accounts.map(publicEmailAccount);
  }

  async update(id: string, input: UpdateEmailAccountDto, userId: string) {
    if (input.status === undefined && input.notes === undefined) {
      throw new BadRequestException("Provide status or notes");
    }
    const existing = await this.prisma.emailAccount.findUnique({
      where: { id },
      select: { id: true }
    });
    if (!existing) throw new NotFoundException("Email account not found");

    const account = await this.prisma.emailAccount.update({
      where: { id },
      data: {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.notes !== undefined ? { notes: input.notes === null ? null : safeNote(input.notes) } : {})
      },
      select: EMAIL_ACCOUNT_PUBLIC_SELECT
    });
    await this.audit.write({
      userId,
      action: "emails.update",
      entity: "email_account",
      entityId: account.id,
      metadata: {
        status: account.status,
        notesChanged: input.notes !== undefined,
        credentialsConfigured: Boolean(account.secretRef)
      }
    });
    return publicEmailAccount(account);
  }

  async importFile(file?: Express.Multer.File, userId?: string) {
    file = requireTextUpload(file, "Email file");
    enforceImportRowLimit(file.buffer.toString("utf8").split(/\r?\n/).length, "Email import");

    const result = await importEmailAccountsFromText(this.prisma, {
      content: file.buffer.toString("utf8"),
      sourceFile: file.originalname
    });

    await this.audit.write({
      userId,
      action: "emails.import",
      entity: "email_account",
      metadata: { imported: result.imported, rejected: result.rejected.length }
    });

    return { imported: result.imported, rejected: result.rejected };
  }
}

function publicEmailAccount(account: {
  id: string;
  email: string;
  provider: string | null;
  status: string;
  projectId: string | null;
  secretRef: string | null;
  sourceFile: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  const { secretRef, notes, ...safe } = account;
  return {
    ...safe,
    notes: notes ? safeNote(notes) : null,
    credentialsConfigured: Boolean(secretRef)
  };
}

function safeNote(value: string) {
  return redactSensitiveText(value)
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 1000);
}
