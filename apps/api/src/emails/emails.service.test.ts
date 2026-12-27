import { BadRequestException } from "@nestjs/common";
import { EmailStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { EmailsService } from "./emails.service";

describe("EmailsService safe account management", () => {
  it("does not return raw secret references or secret-like note values", async () => {
    const secretRef = "CANARY_EMAIL_SECRET_REF";
    const password = "CANARY_EMAIL_PASSWORD";
    const prisma = {
      emailAccount: {
        findMany: vi.fn(async () => [accountRow({ secretRef, notes: `password=${password}` })])
      }
    };

    const result = await createService({ prisma }).list();
    const serialized = JSON.stringify(result);

    expect(result[0]).toMatchObject({ credentialsConfigured: true });
    expect(result[0]).not.toHaveProperty("secretRef");
    expect(serialized).not.toContain(secretRef);
    expect(serialized).not.toContain(password);
  });

  it("redacts stored notes and keeps email, note, and secretRef out of audit metadata", async () => {
    const email = "private-account@example.com";
    const secretRef = "CANARY_EMAIL_SECRET_REF";
    const password = "CANARY_EMAIL_PASSWORD";
    const update = vi.fn(async ({ data }: { data: { status?: EmailStatus; notes?: string | null } }) => accountRow({
      email,
      secretRef,
      status: data.status ?? EmailStatus.available,
      notes: data.notes ?? null
    }));
    const prisma = {
      emailAccount: {
        findUnique: vi.fn(async () => ({ id: "email-1" })),
        update
      }
    };
    const audit = { write: vi.fn(async () => undefined) };
    const service = createService({ prisma, audit });

    const result = await service.update("email-1", {
      status: EmailStatus.disabled,
      notes: `password=${password}`
    }, "admin-1");
    const storedNotes = update.mock.calls[0][0].data.notes;
    const serializedAudit = JSON.stringify(audit.write.mock.calls);

    expect(storedNotes).not.toContain(password);
    expect(JSON.stringify(result)).not.toContain(secretRef);
    expect(serializedAudit).not.toContain(email);
    expect(serializedAudit).not.toContain(password);
    expect(serializedAudit).not.toContain(secretRef);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({
      userId: "admin-1",
      action: "emails.update",
      entityId: "email-1",
      metadata: { status: EmailStatus.disabled, notesChanged: true, credentialsConfigured: true }
    }));
  });

  it("rejects empty updates", async () => {
    await expect(createService().update("email-1", {}, "admin-1")).rejects.toBeInstanceOf(BadRequestException);
  });
});

function createService(overrides: { prisma?: unknown; audit?: unknown } = {}) {
  return new EmailsService(
    (overrides.prisma ?? {}) as never,
    (overrides.audit ?? { write: vi.fn(async () => undefined) }) as never
  );
}

function accountRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "email-1",
    email: "account@example.com",
    provider: "imap",
    status: EmailStatus.available,
    projectId: null,
    secretRef: null,
    sourceFile: "emails.txt",
    notes: null,
    createdAt: new Date("2026-07-20T00:00:00.000Z"),
    updatedAt: new Date("2026-07-21T00:00:00.000Z"),
    ...overrides
  };
}
