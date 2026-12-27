import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  M1_BASELINE_WRITER_PATHS,
  M1_WRITER_OWNERSHIP,
  RELEVANT_PRISMA_WRITE_MODELS,
  assertWriterOwnershipCoverage,
  buildWriterProvenance,
  buildWriterStamp,
  scanDirectPrismaWriters,
} from "./m1-writer-ownership";

const repositoryRoot = resolve(process.cwd());

describe("M1 writer ownership", () => {
  it("audits preexisting site-wide legacy ownership before installing the VNext fence", () => {
    const migration = readFileSync(resolve(repositoryRoot, "apps/api/prisma/migrations/20260817090000_m1_safety_primitives/migration.sql"), "utf8");

    expect(migration).toContain('(job."targetLinkId" IS NULL OR conveyor."targetLinkId" = job."targetLinkId")');
    expect(migration).not.toContain('WHERE job."targetLinkId" IS NOT NULL');
  });

  it("keeps the baseline registry unique and internally consistent", () => {
    expect(M1_BASELINE_WRITER_PATHS).toHaveLength(28);
    expect(new Set(M1_WRITER_OWNERSHIP.map((entry) => entry.path)).size).toBe(M1_WRITER_OWNERSHIP.length);
    expect(new Set(M1_WRITER_OWNERSHIP.map((entry) => entry.writerId)).size).toBe(M1_WRITER_OWNERSHIP.length);
    expect(M1_WRITER_OWNERSHIP.some((entry) => entry.writerId === "platform-legacy-placement-projection")).toBe(false);
  });

  it("finds no unregistered relevant writer and no unregistered direct Job writer", () => {
    const files = {
      ...productionTypeScriptFiles(resolve(repositoryRoot, "apps/api/src")),
      ...productionTypeScriptFiles(resolve(repositoryRoot, "apps/api/scripts")),
    };
    const relevant = scanDirectPrismaWriters(files, RELEVANT_PRISMA_WRITE_MODELS);
    const jobs = scanDirectPrismaWriters(files, ["job"]);

    expect(() => assertWriterOwnershipCoverage(relevant, M1_WRITER_OWNERSHIP)).not.toThrow();
    expect(() => assertWriterOwnershipCoverage(jobs, M1_WRITER_OWNERSHIP)).not.toThrow();
    for (const writer of relevant) {
      const owner = M1_WRITER_OWNERSHIP.find((entry) => entry.path === writer.path)!;
      expect(files[writer.path], `${writer.path} must bind its exact registered writerId`).toContain(`"${owner.writerId}"`);
    }
  });

  it("fails closed for a new direct relevant writer", () => {
    const scan = scanDirectPrismaWriters({
      "apps/api/src/new-undocumented-writer.ts": "await tx.job.create({ data: input });",
    }, RELEVANT_PRISMA_WRITE_MODELS);

    expect(() => assertWriterOwnershipCoverage(scan, M1_WRITER_OWNERSHIP)).toThrowError(
      "UNREGISTERED_PRISMA_WRITER:apps/api/src/new-undocumented-writer.ts:job.create",
    );
  });

  it("builds bounded provenance with explicit legacy-null identifiers", () => {
    expect(buildWriterStamp("resource-lease-service")).toEqual({ writerId: "resource-lease-service", sourceLane: "INCUMBENT" });
    expect(buildWriterProvenance("platform-run-service", {
      runId: "run_1",
      intentId: "intent_1",
      policyVersion: "fulfillment/v1",
    })).toEqual({
      writerId: "platform-run-service",
      sourceLane: "PLATFORM_V1",
      intentId: "intent_1",
      runId: "run_1",
      cohortId: null,
      policyVersion: "fulfillment/v1",
      mutationIntentId: null,
    });
    expect(buildWriterProvenance("legacy-project-service")).toEqual({
      writerId: "legacy-project-service",
      sourceLane: "INCUMBENT",
      intentId: null,
      runId: null,
      cohortId: null,
      policyVersion: null,
      mutationIntentId: null,
    });
    expect(() => buildWriterProvenance("unknown-writer")).toThrowError("WRITER_NOT_REGISTERED:unknown-writer");
    expect(() => buildWriterProvenance("platform-run-service", { runId: "contains secret whitespace" })).toThrowError(
      "WRITER_PROVENANCE_VALUE_INVALID:runId",
    );
    expect(buildWriterStamp("platform-run-service", "VNEXT")).toEqual({ writerId: "platform-run-service", sourceLane: "VNEXT" });
    expect(() => buildWriterStamp("platform-run-service", "INCUMBENT")).toThrowError(
      "WRITER_SOURCE_LANE_NOT_ALLOWED:platform-run-service:INCUMBENT",
    );
    expect(M1_WRITER_OWNERSHIP.find((entry) => entry.writerId === "platform-run-service")).toMatchObject({
      models: expect.arrayContaining(["platformRun", "platformRunEvent"]),
      allowedSourceLanes: ["PLATFORM_V1", "VNEXT", "LEGACY"],
    });
    expect(M1_WRITER_OWNERSHIP.find((entry) => entry.writerId === "platform-conveyor-service")).toMatchObject({ sourceLane: "VNEXT" });
  });
});

function productionTypeScriptFiles(root: string) {
  const files: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".spec.ts")) {
        const path = relative(repositoryRoot, absolute).split("\\").join("/");
        files[path] = readFileSync(absolute, "utf8");
      }
    }
  };
  visit(root);
  return files;
}
