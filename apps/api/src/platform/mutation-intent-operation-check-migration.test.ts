import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExecutionOperation } from "./platform-mutation-admission";

// Every operation admission can record. `satisfies` makes tsc refuse a missing or extra key whenever ExecutionOperation
// changes, so a new operation cannot ship without this test (and so the database check) knowing it.
const ADMITTED_OPERATIONS = {
  REGISTRATION_SUBMIT: true,
  EMAIL_VERIFICATION_SUBMIT: true,
  LOGIN_SUBMIT: true,
  LOGIN_EMAIL_CONFIRMATION_SUBMIT: true,
  PLACEMENT_WRITE: true,
} as const satisfies Record<ExecutionOperation, true>;

const CONSTRAINT = "PlacementMutationIntent_operation_check";
const migrations = resolve(process.cwd(), "apps/api/prisma/migrations");

/** The operation values the newest migration that (re)defines the check allows, applying migrations in name order. */
function effectiveOperationCheck(): string[] | null {
  let values: string[] | null = null;
  for (const name of readdirSync(migrations).filter((entry) => /^\d{14}_/u.test(entry)).sort()) {
    const sql = readFileSync(resolve(migrations, name, "migration.sql"), "utf8");
    if (new RegExp(`DROP CONSTRAINT (?:IF EXISTS )?"${CONSTRAINT}"`, "u").test(sql)) values = null;
    const added = new RegExp(`CONSTRAINT "${CONSTRAINT}"\\s+CHECK\\s*\\(\\s*"operation" IN \\(([^)]*)\\)`, "u").exec(sql);
    if (added) values = [...added[1]!.matchAll(/'([A-Z_]+)'/gu)].map((match) => match[1]!);
  }
  return values;
}

describe("PlacementMutationIntent operation check migration", () => {
  it("allows exactly the operations admission records, including the login e-mail confirmation", () => {
    const allowed = effectiveOperationCheck();
    expect(allowed).not.toBeNull();
    expect([...allowed!].sort()).toEqual(Object.keys(ADMITTED_OPERATIONS).sort());
  });

  it("only widens the m1 check: every originally allowed operation stays allowed", () => {
    const m1 = readFileSync(resolve(migrations, "20260817090000_m1_safety_primitives/migration.sql"), "utf8");
    const original = /"operation" IN \(([^)]*)\)/u.exec(m1)!;
    const before = [...original[1]!.matchAll(/'([A-Z_]+)'/gu)].map((match) => match[1]!);
    expect(before).toEqual(["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"]);
    expect(effectiveOperationCheck()).toEqual(expect.arrayContaining(before));
  });
});
