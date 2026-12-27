import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient, RegistrationMailboxLeaseStatus } from "@prisma/client";

const url = process.env.REGISTRATION_ALLOCATION_TEST_DATABASE_URL;
const test = url ? describe : describe.skip;
const plan = "a".repeat(64);
let first: PrismaClient, second: PrismaClient;

test("RegistrationMailboxLease PostgreSQL concurrency", () => {
  beforeAll(async () => { first = new PrismaClient({ datasources: { db: { url } } }); second = new PrismaClient({ datasources: { db: { url } } }); await first.$connect(); await second.$connect(); });
  afterAll(async () => { await first?.$disconnect(); await second?.$disconnect(); });

  it("permits exactly one overlapping owner claim and leaves one receipt", async () => {
    const fixture = await seed(); const firstLocked = deferred<void>(), secondStarted = deferred<void>();
    const winner = first.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('registration-mailbox:${fixture.emailId}'))`);
      firstLocked.resolve(); await secondStarted.promise;
      return create(tx, fixture, `owner-a-${fixture.emailId}`);
    });
    await firstLocked.promise;
    const loser = second.$transaction(async (tx) => {
      secondStarted.resolve();
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('registration-mailbox:${fixture.emailId}'))`);
      return create(tx, fixture, `owner-b-${fixture.emailId}`);
    });
    const results = await Promise.allSettled([winner, loser]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await first.registrationMailboxLease.count({ where: { emailAccountId: fixture.emailId, status: RegistrationMailboxLeaseStatus.active } })).toBe(1);
    expect(await first.registrationMailboxAllocationReceipt.count({ where: { emailAccountId: fixture.emailId } })).toBe(1);
  });

  it("is idempotent for one owner and permits a different owner only after release", async () => {
    const fixture = await seed(); const ownerA = `owner-a-${fixture.emailId}`, ownerB = `owner-b-${fixture.emailId}`; const lease = await create(first, fixture, ownerA);
    const replay = await first.registrationMailboxLease.findUnique({ where: { ownerIdentity: ownerA }, include: { receipt: true } });
    expect(replay?.id).toBe(lease.id); expect(await first.registrationMailboxAllocationReceipt.count({ where: { emailAccountId: fixture.emailId } })).toBe(1);
    await first.registrationMailboxLease.update({ where: { id: lease.id }, data: { status: RegistrationMailboxLeaseStatus.released, releasedAt: new Date(), releaseReason: "operator_release" } });
    const next = await create(first, fixture, ownerB);
    expect(next.id).not.toBe(lease.id); expect(await first.registrationMailboxAllocationReceipt.count({ where: { emailAccountId: fixture.emailId } })).toBe(2);
  });
});

async function seed() { const suffix = randomUUID(); const siteId = `site-${suffix}`, emailId = `email-${suffix}`; await first.site.create({ data: { id: siteId, domain: `lease-${suffix}.test`, url: `https://lease-${suffix}.test` } }); await first.emailAccount.create({ data: { id: emailId, email: `${suffix}@example.test`, status: "available" } }); return { siteId, emailId, domain: `lease-${suffix}.test` }; }
async function create(db: any, fixture: { siteId: string; emailId: string; domain: string }, ownerIdentity: string) { return db.$transaction ? db.registrationMailboxLease.create({ data: { ownerIdentity, domain: fixture.domain, siteId: fixture.siteId, registrationPlanHash: plan, emailAccountId: fixture.emailId, expiresAt: new Date(Date.now() + 60_000), receipt: { create: { schemaVersion: "registration-mailbox-allocation-receipt-v1", ownerIdentity, domain: fixture.domain, siteId: fixture.siteId, registrationPlanHash: plan, emailAccountId: fixture.emailId, selectionPolicyRevision: "registration-mailbox-selection-v2", selectionRank: 0, allocationHash: `${ownerIdentity}-${fixture.emailId}` } } } }) : db.registrationMailboxLease.create({ data: { ownerIdentity, domain: fixture.domain, siteId: fixture.siteId, registrationPlanHash: plan, emailAccountId: fixture.emailId, expiresAt: new Date(Date.now() + 60_000), receipt: { create: { schemaVersion: "registration-mailbox-allocation-receipt-v1", ownerIdentity, domain: fixture.domain, siteId: fixture.siteId, registrationPlanHash: plan, emailAccountId: fixture.emailId, selectionPolicyRevision: "registration-mailbox-selection-v2", selectionRank: 0, allocationHash: `${ownerIdentity}-${fixture.emailId}` } } } }); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
