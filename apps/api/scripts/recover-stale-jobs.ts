import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Queue } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { legacyPlacementExecutionEnabled } from "../src/common/legacy-placement-execution";
import { hasRunnablePlacementQueueJob, recoverStaleJobs } from "../src/jobs/stale-job-recovery-runner";

loadEnvFile(join(process.cwd(), "..", "..", ".env"));
loadEnvFile(join(process.cwd(), ".env"));

const prisma = new PrismaClient();
const redisUrl = process.env.REDIS_URL ?? "redis://redis:6379";
const dryRun = process.env.STALE_JOBS_DRY_RUN === "true";
const retryDelayMs = Number(process.env.STALE_JOBS_RETRY_DELAY_MS ?? 10_000);

async function main() {
  const allowRequeue = legacyPlacementExecutionEnabled();
  const queue = dryRun || !allowRequeue
    ? null
    : new Queue("placements", { connection: parseRedisUrl(redisUrl) });

  try {
    const result = await recoverStaleJobs(
      prisma,
      (jobId, delayMs) => queue!.add("placement", { jobId }, { jobId, delay: delayMs, removeOnComplete: true, removeOnFail: false }),
      {
        dryRun,
        allowRequeue,
        retryDelayMs,
        ...(queue
          ? { hasQueueJob: async (jobId: string) => hasRunnablePlacementQueueJob(await queue.getJob(jobId)) }
          : {})
      }
    );
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await queue?.close();
  }
}

function parseRedisUrl(input: string) {
  const url = new URL(input);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined
  };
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
          recovered: [],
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
