import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const url = process.env.REGISTRATION_MAIL_RESERVATION_TEST_DATABASE_URL;
const test = url ? describe : describe.skip;
let first: PrismaClient, second: PrismaClient;

test("RegistrationMailReservation PostgreSQL concurrency", () => {
  beforeAll(async () => { first = new PrismaClient({ datasources: { db: { url } } }); second = new PrismaClient({ datasources: { db: { url } } }); await first.$connect(); await second.$connect(); });
  afterAll(async () => { await first?.$disconnect(); await second?.$disconnect(); });

  it("permits exactly one live reservation lifecycle for one execution identity", async () => {
    const fixture = await seed();
    const results = await Promise.allSettled([create(first, fixture, "a"), create(second, fixture, "b")]);
    const outcomes = results.map((result) => result.status === "fulfilled" ? "fulfilled" : `rejected:${String((result.reason as { code?: string; meta?: { target?: unknown }; message?: string }).code ?? (result.reason as { message?: string }).message)}:${JSON.stringify((result.reason as { meta?: { target?: unknown } }).meta?.target ?? "")}`);
    expect(results.filter((result) => result.status === "fulfilled"), outcomes.join(", ")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected"), outcomes.join(", ")).toHaveLength(1);
    expect(await first.registrationMailReservationLifecycle.count({ where: { executionOperationHash: fixture.operation, status: { in: ["RESERVING", "ACTIVE"] } } })).toBe(1);
  });
});

async function seed() {
  const suffix = randomUUID(), domain = `reservation-${suffix}.test`, siteId = `site-${suffix}`, emailAccountId = `email-${suffix}`, operation = createHash("sha256").update(`registration-mail-reservation-test:${suffix}`).digest("hex");
  await first.site.create({ data: { id: siteId, domain, url: `https://${domain}` } });
  await first.emailAccount.create({ data: { id: emailAccountId, email: `${suffix}@example.test`, status: "available" } });
  return { domain, siteId, emailAccountId, operation };
}

async function create(db: PrismaClient, fixture: Awaited<ReturnType<typeof seed>>, discriminator: string) {
  const receipt = await db.registrationMailReservationReceipt.create({ data: {
    schemaVersion: "registration-mail-reservation-v1", domain: fixture.domain, manifestHash: "a".repeat(64), authorityHash: "b".repeat(64), snapshotHash: "c".repeat(64), registrationPlanHash: "d".repeat(64), siteId: fixture.siteId, mailboxBindingHash: "e".repeat(64), emailAccountId: fixture.emailAccountId, recipientHash: "f".repeat(64), executionOperationHash: fixture.operation, purposeRevision: "test", policyRevision: "registration-mail-reservation-v1", freshnessAfter: new Date(), allowedHosts: [fixture.domain], allowedHostsHash: "1".repeat(64), expiresAt: new Date(Date.now() + 60_000), reservationHash: createHash("sha256").update(`registration-mail-reservation-test:${fixture.operation}:${discriminator}`).digest("hex")
  } });
  return db.registrationMailReservationLifecycle.create({ data: { receiptId: receipt.id, executionOperationHash: fixture.operation, status: "RESERVING", expiresAt: new Date(Date.now() + 60_000) } });
}
