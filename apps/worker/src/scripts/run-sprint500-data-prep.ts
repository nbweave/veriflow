import { loadConfig } from "../config";
import { runSprint500EmailImapPreflight } from "../scenarios/sprint500-email-imap-preflight";
import { Sprint500RegistrationApiRepository } from "../scenarios/sprint500-registration-api-repository";
import { runSprint500RegistrationMapBackfill } from "../scenarios/sprint500-registration-map-backfill";

type Mode = "maps" | "emails" | "all";

async function main() {
  const config = loadConfig();
  const repository = new Sprint500RegistrationApiRepository(config);
  const mode = envMode("SPRINT500_DATA_PREP_MODE", "all");
  const output: Record<string, unknown> = {
    mode,
    startedAt: new Date().toISOString()
  };

  if (mode === "maps" || mode === "all") {
    output.registrationMapBackfill = await runSprint500RegistrationMapBackfill(repository, {
      batchSize: envInt("SPRINT500_BACKFILL_BATCH_SIZE", envInt("SPRINT500_BATCH_SIZE", 100)),
      concurrency: envInt("SPRINT500_BACKFILL_CONCURRENCY", envInt("SPRINT500_CONCURRENCY", 10)),
      proxyLimit: envOptionalInt("SPRINT500_BACKFILL_PROXY_LIMIT") ?? envOptionalInt("SPRINT500_PROXY_LIMIT"),
      includeTesting: envBool("SPRINT500_BACKFILL_INCLUDE_TESTING", true),
      domains: envDomains("SPRINT500_TARGET_DOMAINS"),
      navigationTimeoutMs: envInt("SPRINT500_NAVIGATION_TIMEOUT_MS", 20_000),
      settleMs: envInt("SPRINT500_BACKFILL_SETTLE_MS", 750),
      headless: envBool("SPRINT500_HEADLESS", true)
    });
  }

  if (mode === "emails" || mode === "all") {
    output.emailImapPreflight = await runSprint500EmailImapPreflight(repository, {
      limit: envInt("SPRINT500_EMAIL_PREFLIGHT_LIMIT", envInt("SPRINT500_BATCH_SIZE", 100)),
      concurrency: envInt("SPRINT500_EMAIL_PREFLIGHT_CONCURRENCY", envInt("SPRINT500_CONCURRENCY", 10)),
      provider: envString("SPRINT500_EMAIL_PREFLIGHT_PROVIDER"),
      timeoutMs: envInt("SPRINT500_EMAIL_PREFLIGHT_TIMEOUT_MS", 15_000)
    });
  }

  output.finishedAt = new Date().toISOString();
  console.log(JSON.stringify(output, null, 2));
}

function envMode(name: string, fallback: Mode): Mode {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "maps" || value === "emails" || value === "all") return value;
  throw new Error(`${name} must be maps, emails, or all`);
}

function envInt(name: string, fallback: number) {
  const parsed = Number(process.env[name] ?? fallback);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function envOptionalInt(name: string) {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function envBool(name: string, fallback: boolean) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function envString(name: string) {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function envDomains(name: string) {
  return [...new Set((process.env[name] ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""))
    .filter(Boolean))];
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
