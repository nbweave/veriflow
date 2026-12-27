import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlatformMailboxHealthService } from "./platform-mailbox-health.service";
import { emailImapPreflightFresh } from "./platform-registration-resource-allocator.service";

const url = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
(url ? describe : describe.skip)("automatic mailbox health on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: url });
  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());
  async function fixture(probe: () => Promise<boolean>) {
    const id = randomUUID();
    const account = await prisma.emailAccount.create({ data: { email: `${id}@mail.example`, secretRef: `mail-${id}`, notes: "Operator note" } });
    let calls = 0;
    class Health extends PlatformMailboxHealthService {
      protected override async probe() { calls++; return probe(); }
    }
    const service = new Health(prisma as never);
    return { account, service, calls: () => calls };
  }
  it("refreshes stale mailboxes automatically and reuses fresh health without another connection", async () => {
    const f = await fixture(async () => true);
    await f.service.ensureAvailable("site-test", f.account.id);
    const row = await prisma.emailAccount.findUniqueOrThrow({ where: { id: f.account.id } });
    expect(row.imapHealthStatus).toBe("READY");
    expect(row.imapHealthSecretRef).toBe(row.secretRef);
    expect(emailImapPreflightFresh(row.notes, new Date().toISOString())).toBe(true);
    expect(row.notes).toContain("Operator note");
    await f.service.ensureAvailable("site-test", f.account.id);
    expect(f.calls()).toBe(1);
  });
  it("fences concurrent probes across service instances", async () => {
    const f = await fixture(async () => true);
    await Promise.all([f.service.ensureAvailable("site-test", f.account.id), f.service.ensureAvailable("site-test", f.account.id)]);
    expect(f.calls()).toBe(1);
  });
  it("backs off a failed provider without marking the mailbox permanently failed", async () => {
    const f = await fixture(async () => false);
    await f.service.ensureAvailable("site-test", f.account.id);
    await f.service.ensureAvailable("site-test", f.account.id);
    const row = await prisma.emailAccount.findUniqueOrThrow({ where: { id: f.account.id } });
    expect(row).toMatchObject({ status: "available", imapHealthStatus: "UNAVAILABLE", imapHealthToken: null });
    expect(row.notes).toBe("Operator note");
    expect(f.calls()).toBe(1);
  });
  it("does not certify a credential rotated while its old secret was being checked", async () => {
    let id = "";
    const f = await fixture(async () => {
      await prisma.emailAccount.update({ where: { id }, data: { secretRef: `rotated-${id}` } });
      return true;
    });
    id = f.account.id;
    await f.service.ensureAvailable("site-test", id);
    expect((await prisma.emailAccount.findUniqueOrThrow({ where: { id } })).imapHealthStatus).toBeNull();
  });
});
