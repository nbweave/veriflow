import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { runArtifactRetention, type ArtifactRetentionPrisma } from "../src/artifacts/artifact-retention";

loadEnvFile(join(process.cwd(), "..", "..", ".env"));
loadEnvFile(join(process.cwd(), ".env"));

const prisma = new PrismaClient();

async function main() {
  const result = await runArtifactRetention(prisma as unknown as ArtifactRetentionPrisma, {
    artifactRoot: process.env.WORKER_ARTIFACTS_DIR,
    retentionDays: Number(process.env.ARTIFACT_RETENTION_DAYS ?? "14"),
    traceRetentionDays: Number(process.env.ARTIFACT_TRACE_RETENTION_DAYS ?? process.env.ARTIFACT_RETENTION_DAYS ?? "14"),
    screenshotRetentionDays: Number(process.env.ARTIFACT_SCREENSHOT_RETENTION_DAYS ?? process.env.ARTIFACT_RETENTION_DAYS ?? "14"),
    logRetentionDays: Number(process.env.ARTIFACT_LOG_RETENTION_DAYS ?? process.env.ARTIFACT_RETENTION_DAYS ?? "14"),
    batchSize: Number(process.env.ARTIFACT_RETENTION_BATCH_SIZE ?? "1000"),
    dryRun: process.env.ARTIFACT_RETENTION_DRY_RUN === "true",
    sweepExpiredJobDirectories: process.env.ARTIFACT_RETENTION_SWEEP_JOB_DIRS !== "false"
  });

  console.log(JSON.stringify(result, null, 2));
  if (result.failedFiles > 0) process.exitCode = 1;
}

function loadEnvFile(path: string) {
  if (!existsSync(path)) return;
  const content = readFileSync(path, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    if (process.env[key]) continue;
    process.env[key] = parseEnvValue(trimmed.slice(separator + 1).trim());
  }
}

function parseEnvValue(value: string) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

main()
  .catch((error) => {
    console.log(
      JSON.stringify(
        {
          deletedFiles: 0,
          failedFiles: 1,
          error: error instanceof Error ? error.message : String(error)
        },
        null,
        2
      )
    );
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
