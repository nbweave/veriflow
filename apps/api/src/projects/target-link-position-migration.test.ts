import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(resolve(
  process.cwd(),
  "apps/api/prisma/migrations/20260824110000_target_link_position/migration.sql",
), "utf8");

describe("TargetLink position migration", () => {
  it("backfills the canonical project target atomically before enforcing unique positions", () => {
    expect(migration).toContain("BEGIN;");
    expect(migration).toContain('LOCK TABLE "Project" IN ACCESS EXCLUSIVE MODE;');
    expect(migration).toContain('LOCK TABLE "TargetLink" IN ACCESS EXCLUSIVE MODE;');
    expect(migration).toContain('ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0');
    expect(migration).toContain('target."url" = project."targetUrl"');
    expect(migration).toContain("RAISE EXCEPTION");
    expect(migration).toContain('CREATE UNIQUE INDEX "TargetLink_projectId_position_key"');
    expect(migration.trim().endsWith("COMMIT;")).toBe(true);
  });
});
