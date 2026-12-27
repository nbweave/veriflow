import { access, mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  buildArtifactReferenceUpdates,
  normalizeArtifactRetentionOptions,
  runArtifactRetention,
  type ArtifactDbRecord,
  type ArtifactRecordDelegate,
  type ArtifactRetentionPrisma
} from "./artifact-retention";
import { resolveSafeArtifactPath } from "./artifact-paths";

describe("artifact retention", () => {
  it("normalizes invalid options to safe defaults", () => {
    const now = new Date("2026-06-29T12:00:00.000Z");
    const options = normalizeArtifactRetentionOptions({
      artifactRoot: "./artifacts",
      retentionDays: 0,
      batchSize: 0,
      now
    });

    expect(options.retentionDays).toBe(14);
    expect(options.batchSize).toBe(1000);
    expect(options.artifactRoot).toBe(resolve("./artifacts"));
    expect(options.cutoff.toISOString()).toBe("2026-06-15T12:00:00.000Z");
  });

  it("rejects paths outside the artifact root", () => {
    const root = resolve("/tmp/veriflow-artifacts");

    expect(resolveSafeArtifactPath("job-1/worker.log", root).safe).toBe(true);
    expect(resolveSafeArtifactPath("../secret.log", root).safe).toBe(false);
  });

  it("builds field-level cleanup updates only for clearable outcomes", () => {
    const outcomes = new Map([
      ["job-1/screenshot.png", { storedPath: "job-1/screenshot.png", status: "deleted" as const, clearReference: true }],
      ["job-1/trace.zip", { storedPath: "job-1/trace.zip", status: "delete_failed" as const, clearReference: false }]
    ]);

    const updates = buildArtifactReferenceUpdates(
      [
        {
          source: "errorRecord",
          id: "err-1",
          createdAt: new Date(),
          screenshotPath: "job-1/screenshot.png",
          tracePath: "job-1/trace.zip",
          logPath: null
        }
      ],
      outcomes
    );

    expect(updates).toEqual([{ source: "errorRecord", id: "err-1", data: { screenshotPath: null } }]);
  });

  it("deletes stale unprotected artifacts and preserves protected files", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriflow-artifacts-"));
    await mkdir(join(root, "job-old"), { recursive: true });
    await mkdir(join(root, "job-shared"), { recursive: true });
    const stalePath = "job-old/worker.log";
    const sharedPath = "job-shared/trace.zip";
    await writeFile(join(root, stalePath), "old log", "utf8");
    await writeFile(join(root, sharedPath), "shared trace", "utf8");

    const oldDate = new Date("2026-06-01T00:00:00.000Z");
    const recentDate = new Date("2026-06-25T00:00:00.000Z");
    const errorRecords: ArtifactDbRecord[] = [
      { id: "err-old", createdAt: oldDate, screenshotPath: null, tracePath: null, logPath: stalePath },
      { id: "err-recent", createdAt: recentDate, screenshotPath: null, tracePath: sharedPath, logPath: null }
    ];
    const checkRuns: ArtifactDbRecord[] = [
      { id: "check-old", createdAt: oldDate, screenshotPath: null, tracePath: sharedPath, logPath: null }
    ];
    const errorUpdates: Array<{ id: string; data: unknown }> = [];
    const checkUpdates: Array<{ id: string; data: unknown }> = [];
    const prisma = createRetentionPrisma({ errorRecords, checkRuns, errorUpdates, checkUpdates });

    const result = await runArtifactRetention(prisma, {
      artifactRoot: root,
      now: new Date("2026-06-29T00:00:00.000Z"),
      retentionDays: 14,
      batchSize: 10
    });

    await expect(access(join(root, stalePath))).rejects.toThrow();
    await expect(access(join(root, sharedPath))).resolves.toBeUndefined();
    expect(result.deletedFiles).toBe(1);
    expect(result.protectedFiles).toBe(1);
    expect(result.recordsUpdated).toBe(2);
    expect(result.fieldsCleared).toBe(2);
    expect(errorUpdates).toEqual([{ id: "err-old", data: { logPath: null } }]);
    expect(checkUpdates).toEqual([{ id: "check-old", data: { tracePath: null } }]);
  });

  it("expires heavy traces before screenshots and logs", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriflow-artifact-classes-"));
    await mkdir(join(root, "job-old"), { recursive: true });
    const tracePath = "job-old/trace.zip";
    const screenshotPath = "job-old/screenshot.png";
    const logPath = "job-old/worker.log";
    await Promise.all([
      writeFile(join(root, tracePath), "heavy trace", "utf8"),
      writeFile(join(root, screenshotPath), "screenshot", "utf8"),
      writeFile(join(root, logPath), "diagnostic log", "utf8")
    ]);
    const updates: Array<{ id: string; data: unknown }> = [];
    const prisma = createRetentionPrisma({
      errorRecords: [{
        id: "err-1",
        createdAt: new Date("2026-06-19T00:00:00.000Z"),
        screenshotPath,
        tracePath,
        logPath
      }],
      checkRuns: [],
      errorUpdates: updates,
      checkUpdates: []
    });

    const result = await runArtifactRetention(prisma, {
      artifactRoot: root,
      now: new Date("2026-06-29T00:00:00.000Z"),
      traceRetentionDays: 7,
      screenshotRetentionDays: 30,
      logRetentionDays: 30,
      sweepExpiredJobDirectories: false
    });

    await expect(access(join(root, tracePath))).rejects.toThrow();
    await expect(access(join(root, screenshotPath))).resolves.toBeUndefined();
    await expect(access(join(root, logPath))).resolves.toBeUndefined();
    expect(result.deletedFiles).toBe(1);
    expect(updates).toEqual([{ id: "err-1", data: { tracePath: null } }]);
  });

  it("sweeps expired worker and CAPTCHA evidence directories without touching other artifact folders", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriflow-artifact-sweep-"));
    const expiredJob = join(root, "cmr0000000000000000000000");
    const recentJob = join(root, "cmr1111111111111111111111");
    const operatorFolder = join(root, "playwright-pilot");
    const expiredCaptchaEvidence = join(root, `captcha-failure-${"a".repeat(64)}`);
    const expiredRejection = join(root, `captcha-rejection-${"b".repeat(64)}`);
    const recentRejection = join(root, `captcha-rejection-${"c".repeat(64)}`);
    const malformedRejection = join(root, "captcha-rejection-operator");
    const expiredResource = join(root, `captcha-resource-${"d".repeat(64)}`);
    const recentResource = join(root, `captcha-resource-${"e".repeat(64)}`);
    const malformedResource = join(root, "captcha-resource-operator");
    const expiredAttempt = join(root, `captcha-attempt-${"f".repeat(64)}`);
    const recentAttempt = join(root, `captcha-attempt-${"0".repeat(64)}`);
    const malformedAttempt = join(root, "captcha-attempt-operator");
    await Promise.all([expiredJob, recentJob, operatorFolder, expiredCaptchaEvidence,
      expiredRejection, recentRejection, malformedRejection,
      expiredResource, recentResource, malformedResource, expiredAttempt, recentAttempt, malformedAttempt].map((path) => mkdir(path)));
    const expiredFile = join(expiredJob, "trace.zip");
    await writeFile(expiredFile, "old", "utf8");
    await writeFile(join(recentJob, "trace.zip"), "recent", "utf8");
    await writeFile(join(operatorFolder, "report.json"), "old but protected by folder shape", "utf8");
    const expiredCaptchaManifest = join(expiredCaptchaEvidence, "manifest.json");
    await writeFile(expiredCaptchaManifest, "old CAPTCHA evidence", "utf8");
    const expiredRejectionManifest = join(expiredRejection, "manifest.json");
    await writeFile(expiredRejectionManifest, "old pre-provider diagnostic", "utf8");
    const expiredResourceFile = join(expiredResource, "resource.js");
    await writeFile(expiredResourceFile, "/* old protected public script diagnostic */", "utf8");
    const old = new Date("2026-05-01T00:00:00.000Z");
    await utimes(expiredFile, old, old);
    await utimes(expiredJob, old, old);
    await utimes(operatorFolder, old, old);
    await utimes(expiredCaptchaManifest, old, old);
    await utimes(expiredCaptchaEvidence, old, old);
    await utimes(expiredRejectionManifest, old, old);
    await utimes(expiredRejection, old, old);
    await utimes(malformedRejection, old, old);
    await utimes(expiredResourceFile, old, old);
    await utimes(expiredResource, old, old);
    await utimes(malformedResource, old, old);
    await writeFile(join(expiredAttempt, "request.json"), "protected attempt");
    await utimes(join(expiredAttempt, "request.json"), old, old);
    await utimes(expiredAttempt, old, old);
    await utimes(malformedAttempt, old, old);

    const result = await runArtifactRetention(createRetentionPrisma({
      errorRecords: [],
      checkRuns: [],
      errorUpdates: [],
      checkUpdates: []
    }), {
      artifactRoot: root,
      now: new Date("2026-06-29T00:00:00.000Z"),
      retentionDays: 14,
      batchSize: 10
    });

    await expect(access(expiredJob)).rejects.toThrow();
    await expect(access(expiredCaptchaEvidence)).rejects.toThrow();
    await expect(access(expiredRejection)).rejects.toThrow();
    await expect(access(recentRejection)).resolves.toBeUndefined();
    await expect(access(malformedRejection)).resolves.toBeUndefined();
    await expect(access(expiredResource)).rejects.toThrow();
    await expect(access(recentResource)).resolves.toBeUndefined();
    await expect(access(malformedResource)).resolves.toBeUndefined();
    await expect(access(expiredAttempt)).rejects.toThrow();
    await expect(access(recentAttempt)).resolves.toBeUndefined();
    await expect(access(malformedAttempt)).resolves.toBeUndefined();
    await expect(access(recentJob)).resolves.toBeUndefined();
    await expect(access(operatorFolder)).resolves.toBeUndefined();
    expect(result.expiredJobDirectoriesSelected).toBe(5);
    expect(result.expiredJobDirectoriesDeleted).toBe(5);
    expect(result.expiredJobDirectoriesFailed).toBe(0);
  });

  it("Root2616: sweeps expired browser stop bundles with the same retention and keeps recent or malformed ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriflow-artifact-sweep-browser-stop-"));
    const expired = join(root, "browser-stop-955221ae-6ad2-4db5-bc76-21f3015b8ece");
    const recent = join(root, "browser-stop-attempt-1");
    const malformed = join(root, "browser-stop-");
    const operator = join(root, "browser-stop-notes.d");
    await Promise.all([expired, recent, malformed, operator].map((path) => mkdir(path)));
    const old = new Date("2026-05-01T00:00:00.000Z");
    for (const directory of [expired, malformed, operator]) {
      await writeFile(join(directory, "manifest.json"), "{}", "utf8");
      await utimes(join(directory, "manifest.json"), old, old);
      await utimes(directory, old, old);
    }
    await writeFile(join(recent, "manifest.json"), "{}", "utf8");

    const result = await runArtifactRetention(createRetentionPrisma({ errorRecords: [], checkRuns: [], errorUpdates: [], checkUpdates: [] }), {
      artifactRoot: root, now: new Date("2026-06-29T00:00:00.000Z"), retentionDays: 14, batchSize: 10,
    });

    await expect(access(expired)).rejects.toThrow();
    await expect(access(recent)).resolves.toBeUndefined();
    await expect(access(malformed)).resolves.toBeUndefined();
    await expect(access(operator)).resolves.toBeUndefined();
    expect(result.expiredJobDirectoriesSelected).toBe(1);
    expect(result.expiredJobDirectoriesDeleted).toBe(1);
  });
});

function createRetentionPrisma(input: {
  errorRecords: ArtifactDbRecord[];
  checkRuns: ArtifactDbRecord[];
  errorUpdates: Array<{ id: string; data: unknown }>;
  checkUpdates: Array<{ id: string; data: unknown }>;
}): ArtifactRetentionPrisma {
  return {
    errorRecord: createDelegate(input.errorRecords, input.errorUpdates),
    siteCheckRun: createDelegate(input.checkRuns, input.checkUpdates)
  };
}

function createDelegate(records: ArtifactDbRecord[], updates: Array<{ id: string; data: unknown }>): ArtifactRecordDelegate {
  return {
    findMany: vi.fn(async (args) => {
      const where = args.where as { createdAt?: { lt?: Date; gte?: Date }; OR?: Array<Record<string, unknown>> };
      const take = Number(args.take ?? records.length);
      return records.filter((record) => matchesCreatedAt(record, where.createdAt) && matchesOrFilters(record, where.OR)).slice(0, take);
    }),
    update: vi.fn(async (args) => {
      updates.push({ id: args.where.id, data: args.data });
      return {};
    })
  };
}

function matchesCreatedAt(record: ArtifactDbRecord, filter: { lt?: Date; gte?: Date } | undefined) {
  if (!filter) return true;
  if (filter.lt && !(record.createdAt < filter.lt)) return false;
  if (filter.gte && !(record.createdAt >= filter.gte)) return false;
  return true;
}

function matchesOrFilters(record: ArtifactDbRecord, filters: Array<Record<string, unknown>> | undefined) {
  if (!filters) return true;
  return filters.some((filter) => Object.entries(filter).every(([field, rawCondition]) => {
    if (field === "createdAt") return matchesCreatedAt(record, rawCondition as { lt?: Date; gte?: Date });
    const value = record[field as keyof ArtifactDbRecord];
    const condition = rawCondition as { in?: string[]; not?: null };
    if (condition.not === null) return value !== null;
    if (condition.in) return typeof value === "string" && condition.in.includes(value);
    return false;
  }));
}
