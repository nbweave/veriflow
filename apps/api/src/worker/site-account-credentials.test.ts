import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaService } from "../prisma/prisma.service";
import { resolveSiteAccountPassword } from "./site-account-credentials";

const originalSecretsDir = process.env.SECRETS_DIR;

afterEach(() => {
  if (originalSecretsDir === undefined) delete process.env.SECRETS_DIR;
  else process.env.SECRETS_DIR = originalSecretsDir;
});

describe("site-account credential resolution", () => {
  it("creates one DB ref and returns the same password for repeated job payloads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-idempotency-"));
    process.env.SECRETS_DIR = directory;
    const harness = createPrismaHarness();
    const binding = { siteId: "site-1", emailAccountId: "email-1" };

    const first = await resolveSiteAccountPassword(harness.prisma, binding, {
      provisioning: initialRegistrationProbe(),
      forbiddenMailboxPassword: "mailbox-secret-Aa1!"
    });
    const second = await resolveSiteAccountPassword(harness.prisma, binding, {
      provisioning: { kind: "existing_only" },
      forbiddenMailboxPassword: "mailbox-secret-Aa1!"
    });

    expect(second).toBe(first);
    expect(first).not.toBe("mailbox-secret-Aa1!");
    expect(harness.create).toHaveBeenCalledTimes(1);
    expect(harness.rows).toHaveLength(1);
    expect(harness.rows[0]).toEqual({
      siteId: "site-1",
      emailAccountId: "email-1",
      secretRef: expect.stringMatching(/^site_account_[a-f0-9]{24}$/),
      writerId: "site-account-credentials",
      sourceLane: "INCUMBENT",
      policyVersion: "site-account-credential/initial_registration_probe"
    });
    expect(JSON.stringify(harness.rows)).not.toContain(first);
  });

  it("fails closed instead of generating a replacement when referenced material disappears", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-missing-"));
    process.env.SECRETS_DIR = directory;
    const harness = createPrismaHarness();
    const binding = { siteId: "site-1", emailAccountId: "email-1" };
    await resolveSiteAccountPassword(harness.prisma, binding, {
      provisioning: initialRegistrationProbe(),
      forbiddenMailboxPassword: "mailbox-secret-Aa1!"
    });
    await rm(join(directory, "site_accounts.json"));

    await expect(resolveSiteAccountPassword(harness.prisma, binding, {
      provisioning: { kind: "existing_only" },
      forbiddenMailboxPassword: "mailbox-secret-Aa1!"
    }))
      .rejects.toMatchObject({ code: "site_account_secret_not_found" });
    expect(harness.create).toHaveBeenCalledTimes(1);
    await expect(readFile(join(directory, "site_accounts.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed without creating secret material for an unmigrated existing-account flow", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-cutover-"));
    process.env.SECRETS_DIR = directory;
    const harness = createPrismaHarness();
    const binding = { siteId: "site-1", emailAccountId: "email-1" };

    await expect(resolveSiteAccountPassword(harness.prisma, binding, {
      provisioning: { kind: "existing_only" },
      forbiddenMailboxPassword: "mailbox-secret-Aa1!"
    })).rejects.toMatchObject({ code: "site_account_credential_cutover_required" });

    expect(harness.create).not.toHaveBeenCalled();
    expect(harness.findPreviousProbe).not.toHaveBeenCalled();
    await expect(readFile(join(directory, "site_accounts.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a registration-probe retry and an initial probe with earlier registration history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-registration-cutover-"));
    process.env.SECRETS_DIR = directory;
    const binding = { siteId: "site-1", emailAccountId: "email-1" };
    const retryHarness = createPrismaHarness();

    await expect(resolveSiteAccountPassword(retryHarness.prisma, binding, {
      provisioning: { ...initialRegistrationProbe(), attempt: 2 }
    })).rejects.toMatchObject({ code: "site_account_credential_cutover_required" });
    expect(retryHarness.findPreviousProbe).not.toHaveBeenCalled();

    const priorHistoryHarness = createPrismaHarness({ previousRegistrationProbeId: "job-earlier" });
    await expect(resolveSiteAccountPassword(priorHistoryHarness.prisma, binding, {
      provisioning: initialRegistrationProbe()
    })).rejects.toMatchObject({ code: "site_account_credential_cutover_required" });
    expect(priorHistoryHarness.findPreviousProbe).toHaveBeenCalledTimes(1);
    expect(priorHistoryHarness.create).not.toHaveBeenCalled();
    await expect(readFile(join(directory, "site_accounts.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("allows an explicit password-recovery scenario and keeps its repeated payload idempotent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-site-account-recovery-"));
    process.env.SECRETS_DIR = directory;
    const harness = createPrismaHarness({ previousRegistrationProbeId: "job-earlier" });
    const binding = { siteId: "site-1", emailAccountId: "email-1" };

    const first = await resolveSiteAccountPassword(harness.prisma, binding, {
      provisioning: { kind: "password_recovery" }
    });
    const repeated = await resolveSiteAccountPassword(harness.prisma, binding, {
      provisioning: { kind: "password_recovery" }
    });

    expect(repeated).toBe(first);
    expect(harness.findPreviousProbe).not.toHaveBeenCalled();
    expect(harness.create).toHaveBeenCalledTimes(1);
  });
});

function initialRegistrationProbe() {
  return {
    kind: "initial_registration_probe" as const,
    jobId: "job-current",
    jobCreatedAt: new Date("2026-07-22T10:00:00.000Z"),
    attempt: 1
  };
}

function createPrismaHarness(options: { previousRegistrationProbeId?: string } = {}) {
  const rows: Array<{ siteId: string; emailAccountId: string; secretRef: string }> = [];
  const create = vi.fn(async ({ data }: { data: { siteId: string; emailAccountId: string; secretRef: string } }) => {
    rows.push({ ...data });
    return { id: `credential-${rows.length}` };
  });
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    job: {
      findFirst: vi.fn(async () => options.previousRegistrationProbeId
        ? { id: options.previousRegistrationProbeId }
        : null)
    },
    siteAccountCredential: {
      findFirst: vi.fn(async ({ where }: { where: { siteId: string; emailAccountId: string } }) => {
        const binding = where;
        const row = rows.find((item) => item.siteId === binding.siteId && item.emailAccountId === binding.emailAccountId);
        return row ? { secretRef: row.secretRef } : null;
      }),
      create
    }
  };
  const prisma = {
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<string>) => callback(tx))
  } as unknown as PrismaService;
  return { prisma, rows, create, findPreviousProbe: tx.job.findFirst };
}
