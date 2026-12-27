import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionOperation } from "./platform-mutation-admission";

/**
 * Real-PostgreSQL check of the PlacementMutationIntent operation CHECK (Root3170). The fake clients of the unit tests have
 * no database checks, so they cannot show that, without migration 20261109130000, the login e-mail confirmation's intent
 * insert fails the check (SQLSTATE 23514, which Prisma reports as PrismaClientUnknownRequestError without a code). That
 * mechanism is reproduced here on a local disposable database. It matches the live admit failure's diagnostic, but the
 * live database's check and the statement that failed live were not observed.
 *
 * Synthetic values only, against a disposable loopback database migrated with every repository migration (the offline
 * PG fixture). It reads MUTATION_INTENT_CHECK_TEST_DATABASE_URL, then CANONICAL_CONSISTENCY_TEST_DATABASE_URL.
 *
 * Each insert names parent rows that do not exist. PostgreSQL checks CHECK constraints while it forms the row and foreign
 * keys only in their end-of-statement triggers, so an operation the check admits fails on a foreign key (P2003) and one
 * it refuses fails on the check. Nothing is ever committed.
 */
const databaseUrl = process.env.MUTATION_INTENT_CHECK_TEST_DATABASE_URL?.trim() || process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL?.trim() || undefined;
const suite = databaseUrl ? describe : describe.skip;

const ADMITTED_OPERATIONS = {
  REGISTRATION_SUBMIT: true,
  EMAIL_VERIFICATION_SUBMIT: true,
  LOGIN_SUBMIT: true,
  LOGIN_EMAIL_CONFIRMATION_SUBMIT: true,
  PLACEMENT_WRITE: true,
} as const satisfies Record<ExecutionOperation, true>;
const CHECK = "PlacementMutationIntent_operation_check";

suite("PlacementMutationIntent operation check (PostgreSQL)", () => {
  let prisma: PrismaClient;
  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    await prisma.$connect();
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  const insert = (operation: string, ordinal: number) => prisma.placementMutationIntent.create({
    data: {
      idempotencyKey: `operation-check:${operation}:${ordinal}`,
      runId: "operation-check-missing-run",
      conveyorAttemptId: "operation-check-missing-attempt",
      siteId: "operation-check-missing-site",
      mutationGeneration: ordinal,
      leaseGeneration: 1,
      leaseOwner: "operation-check",
      mutationClass: operation,
      operation,
      logicalMutationOrdinal: 1,
      fulfillmentRef: `operation-check:${ordinal}`,
      writerId: "platform-mutation-admission",
      sourceLane: "VNEXT",
      status: "PREPARED",
    },
  });

  it("the database check names exactly the operations admission records", async () => {
    const rows = await prisma.$queryRaw<Array<{ definition: string }>>`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = '"PlacementMutationIntent"'::regclass AND conname = ${CHECK}`;
    expect(rows).toHaveLength(1);
    const allowed = [...rows[0]!.definition.matchAll(/'([A-Z_]+)'::text/gu)].map((match) => match[1]!);
    expect(allowed.sort()).toEqual(Object.keys(ADMITTED_OPERATIONS).sort());
  });

  it("every admitted operation passes the check (the insert stops on a missing parent row instead)", async () => {
    let ordinal = 0;
    for (const operation of Object.keys(ADMITTED_OPERATIONS)) {
      ordinal += 1;
      const error = await insert(operation, ordinal).then(() => null, (caught: unknown) => caught);
      expect(error, operation).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect((error as Prisma.PrismaClientKnownRequestError).code, operation).toBe("P2003");
    }
    expect(await prisma.placementMutationIntent.count({ where: { leaseOwner: "operation-check" } })).toBe(0);
  });

  it("an operation outside the check still fails on it, as an unknown request error without a code", async () => {
    const error = await insert("NOT_AN_ADMITTED_OPERATION", 99).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Prisma.PrismaClientUnknownRequestError);
    expect(error).not.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(String((error as Error).message)).toContain(CHECK);
    expect(String((error as Error).message)).toContain("23514");
  });
});
