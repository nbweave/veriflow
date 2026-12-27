import { lstat, readdir, rm, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { ConfigService } from "@nestjs/config";
import { defaultArtifactRoot, resolveSafeArtifactPath } from "./artifact-paths";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ARTIFACT_RETENTION_DAYS = 14;
const ARTIFACT_FIELDS = ["screenshotPath", "tracePath", "logPath"] as const;

export type ArtifactField = (typeof ARTIFACT_FIELDS)[number];
export type ArtifactSource = "errorRecord" | "siteCheckRun";

export interface ArtifactDbRecord {
  id: string;
  createdAt: Date;
  screenshotPath: string | null;
  tracePath: string | null;
  logPath: string | null;
}

export interface ArtifactRetentionPrisma {
  errorRecord: ArtifactRecordDelegate;
  siteCheckRun: ArtifactRecordDelegate;
}

export interface ArtifactRecordDelegate {
  findMany(args: Record<string, unknown>): Promise<ArtifactDbRecord[]>;
  update(args: { where: { id: string }; data: Partial<Record<ArtifactField, null>> }): Promise<unknown>;
}

export interface ArtifactRetentionOptions {
  artifactRoot?: string;
  retentionDays?: number;
  screenshotRetentionDays?: number;
  traceRetentionDays?: number;
  logRetentionDays?: number;
  batchSize?: number;
  dryRun?: boolean;
  sweepExpiredJobDirectories?: boolean;
  now?: Date;
}

export interface NormalizedArtifactRetentionOptions {
  artifactRoot: string;
  retentionDays: number;
  fieldRetentionDays: Record<ArtifactField, number>;
  fieldCutoffs: Record<ArtifactField, Date>;
  batchSize: number;
  dryRun: boolean;
  sweepExpiredJobDirectories: boolean;
  now: Date;
  cutoff: Date;
}

export interface ArtifactPathOutcome {
  storedPath: string;
  filePath?: string;
  status: "dry_run" | "deleted" | "missing" | "protected" | "unsafe" | "not_file" | "delete_failed";
  clearReference: boolean;
  error?: string;
}

export interface ArtifactRetentionResult {
  dryRun: boolean;
  artifactRoot: string;
  cutoff: string;
  selectedRecords: number;
  candidateFiles: number;
  protectedFiles: number;
  deletedFiles: number;
  missingFiles: number;
  unsafeFiles: number;
  skippedFiles: number;
  failedFiles: number;
  recordsUpdated: number;
  fieldsCleared: number;
  emptyDirsRemoved: number;
  expiredJobDirectoriesSelected: number;
  expiredJobDirectoriesDeleted: number;
  expiredJobDirectoriesFailed: number;
  outcomes: ArtifactPathOutcome[];
}

interface SourceRecord extends ArtifactDbRecord {
  source: ArtifactSource;
}

export function getArtifactRetentionOptionsFromConfig(config: ConfigService): ArtifactRetentionOptions {
  const retentionDays = Number(config.get<string>("ARTIFACT_RETENTION_DAYS", String(DEFAULT_ARTIFACT_RETENTION_DAYS)));
  return {
    artifactRoot: config.get<string>("WORKER_ARTIFACTS_DIR", defaultArtifactRoot()),
    retentionDays,
    screenshotRetentionDays: Number(config.get<string>("ARTIFACT_SCREENSHOT_RETENTION_DAYS", String(retentionDays))),
    traceRetentionDays: Number(config.get<string>("ARTIFACT_TRACE_RETENTION_DAYS", String(retentionDays))),
    logRetentionDays: Number(config.get<string>("ARTIFACT_LOG_RETENTION_DAYS", String(retentionDays))),
    batchSize: Number(config.get<string>("ARTIFACT_RETENTION_BATCH_SIZE", "1000")),
    dryRun: config.get<string>("ARTIFACT_RETENTION_DRY_RUN", "false") === "true",
    sweepExpiredJobDirectories: config.get<string>("ARTIFACT_RETENTION_SWEEP_JOB_DIRS", "true") !== "false"
  };
}

export function normalizeArtifactRetentionOptions(input: ArtifactRetentionOptions = {}): NormalizedArtifactRetentionOptions {
  const now = input.now ?? new Date();
  const retentionDays =
    Number.isFinite(input.retentionDays) && input.retentionDays! >= 1
      ? Math.floor(input.retentionDays!)
      : DEFAULT_ARTIFACT_RETENTION_DAYS;
  const batchSize = Number.isFinite(input.batchSize) && input.batchSize! >= 1 ? Math.floor(input.batchSize!) : 1000;
  const artifactRoot = resolve(input.artifactRoot ?? defaultArtifactRoot());
  const fieldRetentionDays = {
    screenshotPath: normalizedRetentionDays(input.screenshotRetentionDays, retentionDays),
    tracePath: normalizedRetentionDays(input.traceRetentionDays, retentionDays),
    logPath: normalizedRetentionDays(input.logRetentionDays, retentionDays)
  } satisfies Record<ArtifactField, number>;
  const fieldCutoffs = Object.fromEntries(
    ARTIFACT_FIELDS.map((field) => [field, new Date(now.getTime() - fieldRetentionDays[field] * DAY_MS)])
  ) as Record<ArtifactField, Date>;
  const directoryRetentionDays = Math.max(...Object.values(fieldRetentionDays));

  return {
    artifactRoot,
    retentionDays,
    fieldRetentionDays,
    fieldCutoffs,
    batchSize,
    dryRun: input.dryRun ?? false,
    sweepExpiredJobDirectories: input.sweepExpiredJobDirectories ?? true,
    now,
    cutoff: new Date(now.getTime() - directoryRetentionDays * DAY_MS)
  };
}

export async function runArtifactRetention(
  prisma: ArtifactRetentionPrisma,
  input: ArtifactRetentionOptions = {}
): Promise<ArtifactRetentionResult> {
  const options = normalizeArtifactRetentionOptions(input);
  const selected = await findStaleArtifactRecords(prisma, options.fieldCutoffs, options.batchSize);
  const rawPaths = unique(selected.flatMap((record) => collectExpiredArtifactPaths(record, options.fieldCutoffs).map((entry) => entry.path)));
  const protectedPaths = await findProtectedArtifactPaths(prisma, rawPaths, options.fieldCutoffs);
  const outcomes = new Map<string, ArtifactPathOutcome>();
  let emptyDirsRemoved = 0;

  for (const storedPath of rawPaths) {
    const outcome = await evaluateArtifactPath(storedPath, protectedPaths, options);
    outcomes.set(storedPath, outcome);
    if (outcome.status === "deleted" && outcome.filePath) {
      emptyDirsRemoved += await pruneEmptyArtifactDirs(dirname(outcome.filePath), options.artifactRoot);
    }
  }

  const updates = buildArtifactReferenceUpdates(selected, outcomes);
  if (!options.dryRun) {
    for (const update of updates) {
      await prisma[update.source].update({ where: { id: update.id }, data: update.data });
    }
  }

  const outcomeValues = Array.from(outcomes.values());
  const directorySweep = options.sweepExpiredJobDirectories
    ? await sweepExpiredJobArtifactDirectories(options)
    : { selected: 0, deleted: 0, failed: 0 };
  return {
    dryRun: options.dryRun,
    artifactRoot: options.artifactRoot,
    cutoff: options.cutoff.toISOString(),
    selectedRecords: selected.length,
    candidateFiles: rawPaths.length,
    protectedFiles: countStatus(outcomeValues, "protected"),
    deletedFiles: countStatus(outcomeValues, "deleted"),
    missingFiles: countStatus(outcomeValues, "missing"),
    unsafeFiles: countStatus(outcomeValues, "unsafe"),
    skippedFiles: countStatus(outcomeValues, "dry_run") + countStatus(outcomeValues, "not_file"),
    failedFiles: countStatus(outcomeValues, "delete_failed"),
    recordsUpdated: options.dryRun ? 0 : updates.length,
    fieldsCleared: options.dryRun ? 0 : updates.reduce((total, update) => total + Object.keys(update.data).length, 0),
    emptyDirsRemoved,
    expiredJobDirectoriesSelected: directorySweep.selected,
    expiredJobDirectoriesDeleted: directorySweep.deleted,
    expiredJobDirectoriesFailed: directorySweep.failed,
    outcomes: outcomeValues
  };
}

async function sweepExpiredJobArtifactDirectories(options: NormalizedArtifactRetentionOptions) {
  let entries;
  try {
    entries = await readdir(options.artifactRoot, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return { selected: 0, deleted: 0, failed: 0 };
    throw error;
  }

  const expired: string[] = [];
  for (const entry of entries) {
    if (expired.length >= options.batchSize) break;
    if (!entry.isDirectory() || !isWorkerJobArtifactDirectory(entry.name)) continue;
    const directory = resolve(options.artifactRoot, entry.name);
    if (!(await artifactDirectoryExpired(directory, options.cutoff))) continue;
    expired.push(directory);
  }

  if (options.dryRun) return { selected: expired.length, deleted: 0, failed: 0 };
  let deleted = 0;
  let failed = 0;
  for (const directory of expired) {
    try {
      await rm(directory, { recursive: true, force: false });
      deleted += 1;
    } catch (error) {
      if (isMissingFileError(error)) {
        deleted += 1;
      } else {
        failed += 1;
      }
    }
  }
  return { selected: expired.length, deleted, failed };
}

async function artifactDirectoryExpired(directory: string, cutoff: Date) {
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return false;
  let newestMtimeMs = directoryStat.mtimeMs;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = resolve(directory, entry.name);
    const childStat = await lstat(child);
    newestMtimeMs = Math.max(newestMtimeMs, childStat.mtimeMs);
  }
  return newestMtimeMs < cutoff.getTime();
}

function isWorkerJobArtifactDirectory(name: string) {
  // Worker artifacts are stored under a CUID job id, a content-addressed
  // CAPTCHA evidence id, or a per-attempt browser stop bundle (Root2616,
  // browser-stop-evidence.ts browserStopBundleName). Restricting the sweep to
  // these shapes protects reports, pilot output and operator-created folders.
  return (/^c[a-z0-9]{20,40}$/.test(name) || /^captcha-(?:failure|rejection|resource|attempt)-[a-f0-9]{64}$/u.test(name)
    || /^browser-stop-[A-Za-z0-9_-]{1,80}$/u.test(name))
    && basename(name) === name;
}

export function collectArtifactPaths(record: ArtifactDbRecord): Array<{ field: ArtifactField; path: string }> {
  return ARTIFACT_FIELDS.flatMap((field) => {
    const value = record[field];
    return value ? [{ field, path: value }] : [];
  });
}

export function buildArtifactReferenceUpdates(records: SourceRecord[], outcomes: Map<string, ArtifactPathOutcome>) {
  return records.flatMap((record) => {
    const data: Partial<Record<ArtifactField, null>> = {};
    for (const { field, path } of collectArtifactPaths(record)) {
      if (outcomes.get(path)?.clearReference) {
        data[field] = null;
      }
    }
    if (!Object.keys(data).length) return [];
    return [{ source: record.source, id: record.id, data }];
  });
}

async function findStaleArtifactRecords(
  prisma: ArtifactRetentionPrisma,
  cutoffs: Record<ArtifactField, Date>,
  batchSize: number
): Promise<SourceRecord[]> {
  const errorRecords = await prisma.errorRecord.findMany({
    where: { OR: staleArtifactFilters(cutoffs) },
    select: artifactRecordSelect(),
    orderBy: [{ createdAt: "asc" }],
    take: batchSize
  });
  const remaining = Math.max(0, batchSize - errorRecords.length);
  const checkRuns =
    remaining > 0
      ? await prisma.siteCheckRun.findMany({
          where: { OR: staleArtifactFilters(cutoffs) },
          select: artifactRecordSelect(),
          orderBy: [{ createdAt: "asc" }],
          take: remaining
        })
      : [];

  return [
    ...errorRecords.map((record) => ({ ...record, source: "errorRecord" as const })),
    ...checkRuns.map((record) => ({ ...record, source: "siteCheckRun" as const }))
  ];
}

async function findProtectedArtifactPaths(
  prisma: ArtifactRetentionPrisma,
  paths: string[],
  cutoffs: Record<ArtifactField, Date>
) {
  const protectedPaths = new Set<string>();
  for (const chunk of chunkArray(paths, 250)) {
    const [errors, checks] = await Promise.all([
      prisma.errorRecord.findMany({
        where: { OR: artifactPathInFilters(chunk) },
        select: artifactRecordSelect()
      }),
      prisma.siteCheckRun.findMany({
        where: { OR: artifactPathInFilters(chunk) },
        select: artifactRecordSelect()
      })
    ]);
    for (const record of [...errors, ...checks]) {
      for (const { field, path } of collectArtifactPaths(record)) {
        if (record.createdAt >= cutoffs[field]) protectedPaths.add(path);
      }
    }
  }
  return protectedPaths;
}

async function evaluateArtifactPath(
  storedPath: string,
  protectedPaths: Set<string>,
  options: NormalizedArtifactRetentionOptions
): Promise<ArtifactPathOutcome> {
  const resolved = resolveSafeArtifactPath(storedPath, options.artifactRoot);
  if (!resolved.safe) {
    return { storedPath, filePath: resolved.filePath, status: "unsafe", clearReference: true };
  }
  if (protectedPaths.has(storedPath)) {
    return { storedPath, filePath: resolved.filePath, status: "protected", clearReference: true };
  }
  if (options.dryRun) {
    return { storedPath, filePath: resolved.filePath, status: "dry_run", clearReference: false };
  }

  try {
    const fileStat = await stat(resolved.filePath);
    if (!fileStat.isFile()) {
      return { storedPath, filePath: resolved.filePath, status: "not_file", clearReference: true };
    }
  } catch (error) {
    if (isMissingFileError(error)) {
      return { storedPath, filePath: resolved.filePath, status: "missing", clearReference: true };
    }
    return {
      storedPath,
      filePath: resolved.filePath,
      status: "delete_failed",
      clearReference: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }

  try {
    await unlink(resolved.filePath);
    return { storedPath, filePath: resolved.filePath, status: "deleted", clearReference: true };
  } catch (error) {
    if (isMissingFileError(error)) {
      return { storedPath, filePath: resolved.filePath, status: "missing", clearReference: true };
    }
    return {
      storedPath,
      filePath: resolved.filePath,
      status: "delete_failed",
      clearReference: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function pruneEmptyArtifactDirs(startDir: string, artifactRoot: string) {
  let current = startDir;
  let removed = 0;
  while (current !== artifactRoot && resolveSafeArtifactPath(current, artifactRoot).safe) {
    try {
      const entries = await readdir(current);
      if (entries.length > 0) break;
      await rmdir(current);
      removed += 1;
      current = dirname(current);
    } catch {
      break;
    }
  }
  return removed;
}

function artifactRecordSelect() {
  return {
    id: true,
    createdAt: true,
    screenshotPath: true,
    tracePath: true,
    logPath: true
  };
}

function staleArtifactFilters(cutoffs: Record<ArtifactField, Date>) {
  return ARTIFACT_FIELDS.map((field) => ({
    createdAt: { lt: cutoffs[field] },
    [field]: { not: null }
  }));
}

function collectExpiredArtifactPaths(record: ArtifactDbRecord, cutoffs: Record<ArtifactField, Date>) {
  return collectArtifactPaths(record).filter(({ field }) => record.createdAt < cutoffs[field]);
}

function normalizedRetentionDays(value: number | undefined, fallback: number) {
  return Number.isFinite(value) && value! >= 1 ? Math.floor(value!) : fallback;
}

function artifactPathInFilters(paths: string[]) {
  return ARTIFACT_FIELDS.map((field) => ({ [field]: { in: paths } }));
}

function unique(values: string[]) {
  return Array.from(new Set(values));
}

function chunkArray<T>(values: T[], size: number) {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function countStatus(outcomes: ArtifactPathOutcome[], status: ArtifactPathOutcome["status"]) {
  return outcomes.filter((outcome) => outcome.status === status).length;
}

function isMissingFileError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ENOENT";
}
