import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 1) {
  const item = process.argv[index];
  if (!item.startsWith("--")) continue;
  const key = item.slice(2);
  const next = process.argv[index + 1];
  if (next && !next.startsWith("--")) {
    args.set(key, next);
    index += 1;
  } else {
    args.set(key, "true");
  }
}

const output = resolve(args.get("output") ?? ".env");
if (existsSync(output) && args.get("force") !== "true") {
  console.error(`${output} already exists. Use --force to overwrite.`);
  process.exit(1);
}

const vpsIp = args.get("vps-ip") ?? "";
const appDomain = args.get("domain") ?? (vpsIp ? `veriflow-${vpsIp.replaceAll(".", "-")}.example.test` : "veriflow.example.com");
const adminEmail = args.get("admin-email") ?? `admin@${appDomain}`;
const caddyEmail = args.get("caddy-email") ?? adminEmail;

const env = {
  APP_DOMAIN: appDomain,
  PUBLIC_APP_URL: `https://${appDomain}`,
  CADDY_EMAIL: caddyEmail,
  POSTGRES_DB: "veriflow",
  POSTGRES_USER: "veriflow",
  POSTGRES_PASSWORD: secret(32),
  DATABASE_URL: "",
  REDIS_URL: "redis://redis:6379",
  NODE_ENV: "production",
  API_PORT: "4000",
  JWT_SECRET: secret(48),
  ADMIN_EMAIL: adminEmail,
  ADMIN_PASSWORD: readablePassword(),
  ADMIN_TOTP_SECRET_BASE32: base32(randomBytes(20)),
  AUTH_COOKIE_SECURE: "true",
  AUTH_LOGIN_MAX_ATTEMPTS: "5",
  AUTH_LOGIN_WINDOW_MS: "900000",
  AUTH_LOGIN_BLOCK_MS: "900000",
  CORS_ALLOWED_ORIGINS: `https://${appDomain}`,
  WEB_PORT: "3000",
  NEXT_PUBLIC_API_URL: "/api",
  INTERNAL_API_URL: "http://api:4000",
  API_BASE_URL: "http://api:4000/api",
  WORKER_CONCURRENCY: "20",
  WORKER_ARTIFACTS_DIR: "/app/artifacts",
  WORKER_HEARTBEAT_FILE: "/tmp/veriflow-worker-heartbeat.json",
  WORKER_HEARTBEAT_INTERVAL_MS: "10000",
  WORKER_HEARTBEAT_MAX_AGE_MS: "45000",
  WORKER_TRACE_SUCCESS_SAMPLE_PERCENT: "0",
  BROWSER_POOL_MAX_BROWSERS: "2",
  BROWSER_POOL_MAX_CONTEXTS_PER_BROWSER: "10",
  BROWSER_POOL_RECYCLE_AFTER_CONTEXTS: "100",
  BROWSER_POOL_RECYCLE_AFTER_ERRORS: "3",
  BROWSER_POOL_ACQUIRE_TIMEOUT_MS: "45000",
  BROWSER_POOL_LAUNCH_TIMEOUT_MS: "30000",
  BROWSER_POOL_SHUTDOWN_GRACE_MS: "900000",
  PUBLIC_LINK_VERIFIER_CONCURRENCY: "10",
  PUBLIC_LINK_VERIFIER_RECYCLE_AFTER: "250",
  PUBLIC_LINK_VERIFIER_ACQUIRE_TIMEOUT_MS: "60000",
  WORKER_CALLBACK_TOKEN: secret(40),
  AI_PROVIDER_ENABLED: "false",
  BROWSER_EXECUTION_ENABLED: "false",
  REGISTRATION_MUTATION_ENABLED: "false",
  PLACEMENT_MUTATION_ENABLED: "false",
  LEGACY_EXECUTOR_ENABLED: "false",
  VNEXT_SHADOW_ENABLED: "false",
  VNEXT_LIVE_COHORT_ENABLED: "false",
  NEW_PLATFORM_PIPELINE: "false",
  NEW_ADAPTER_RESOLVER: "false",
  NEW_PLATFORM_UI: "false",
  PLATFORM_CANARY_EXECUTION: "false",
  PLATFORM_PRODUCTION_CANARY: "false",
  AUTHENTICATED_READONLY_DISCOVERY: "false",
  AI_EVIDENCE_ACQUISITION_ENABLED: "false",
  AI_ADAPTER_AUTO_PROMOTION: "false",
  SCALING_TARGET_PROJECTS: "20",
  SCALING_TARGET_LINKS_PER_PROJECT: "500",
  SCALING_TARGET_WORKER_CONCURRENCY: "20",
  QUEUE_MAX_WAITING_JOBS: "10000",
  QUEUE_MAX_ACTIVE_JOBS: "20",
  SITE_MAX_CONCURRENT_PER_DOMAIN: "1",
  SITE_MAX_CONCURRENT_PER_SITE: "1",
  PROJECT_MAX_CONCURRENT_JOBS: "1",
  PROXY_POOL_MAX_CONCURRENT_JOBS: "20",
  RUNTIME_THROTTLE_RETRY_DELAY_MS: "30000",
  RESOURCE_LEASE_TTL_SECONDS: "900",
  SITE_COOLDOWN_MINUTES: "30",
  SITE_COOLDOWN_FAILURE_THRESHOLD: "2",
  PROJECT_BATCH_MAX_PROJECTS: "20",
  PROJECT_BATCH_WAVE_SIZE: "20",
  LEARNING_PREFLIGHT_CONCURRENCY: "6",
  LEARNING_PREFLIGHT_TIMEOUT_MS: "8000",
  LEARNING_PREFLIGHT_SETTLE_MS: "750",
  LEARNING_PREFLIGHT_MAX_ENTRY_LINKS: "1",
  LEARNING_PREFLIGHT_MAX_ENTRY_URLS: "4",
  LEARNING_PREFLIGHT_MAX_HTML_BYTES: "2000000",
  LEARNING_PREFLIGHT_PROXY_MODE: "challenge_fallback",
  LEARNING_PREFLIGHT_PROXY_POOL_SIZE: "2",
  LEARNING_PREFLIGHT_PROXY_ATTEMPTS: "1",
  LEARNING_PREFLIGHT_PROXY_MAX_AGE_HOURS: "72",
  PUBLIC_REGISTRATION_AUTORUN_STAGES: "4,4,2,3,4,1",
  PUBLIC_REGISTRATION_AUTORUN_INTERVAL_MS: "30000",
  PUBLIC_REGISTRATION_AUTORUN_LIMIT: "100",
  PUBLIC_REGISTRATION_AUTORUN_CAPTCHA_PROVIDER: "capmonster",
  PUBLIC_REGISTRATION_AUTORUN_TARGET_URL: "",
  PUBLIC_REGISTRATION_AUTORUN_DESCRIPTION: "VeriFlow public registration placement verification.",
  PUBLIC_REGISTRATION_AUTORUN_PLACEMENT_BUDGET: "5",
  PUBLIC_REGISTRATION_AUTORUN_JOB_BUDGET: "10",
  STAGED_COORDINATOR_RELEASE_SHA: "",
  PUBLIC_REGISTRATION_PERMISSION_LIMIT: "5000",
  ARTIFACT_RETENTION_ENABLED: "true",
  ARTIFACT_RETENTION_RUN_ON_START: "true",
  ARTIFACT_RETENTION_DAYS: "14",
  ARTIFACT_TRACE_RETENTION_DAYS: "7",
  ARTIFACT_SCREENSHOT_RETENTION_DAYS: "30",
  ARTIFACT_LOG_RETENTION_DAYS: "30",
  ARTIFACT_RETENTION_INTERVAL_MS: "86400000",
  ARTIFACT_RETENTION_BATCH_SIZE: "10000",
  ARTIFACT_RETENTION_DRY_RUN: "false",
  ARTIFACT_RETENTION_SWEEP_JOB_DIRS: "true",
  DEPLOY_QUEUE_DRAIN_TIMEOUT_MS: "1020000",
  DISCOVERY_WORKER_CONCURRENCY: "1",
  AHREFS_CACHE_TTL_DAYS: "30",
  DISCOVERY_EXCLUSION_TTL_DAYS: "30",
  OPENAI_API_BASE_URL: "https://api.openai.com/v1",
  OPENAI_API_KEY: args.get("openai-api-key") ?? "",
  SERPER_API_KEY: args.get("serper-api-key") ?? "",
  SERPAPI_KEY: args.get("serpapi-key") ?? "",
  AHREFS_API_KEY: args.get("ahrefs-api-key") ?? "",
  OPENAI_ERROR_DIAGNOSTIC_MODEL: "gpt-4.1-mini",
  OPENAI_ERROR_DIAGNOSTIC_TIMEOUT_MS: "12000",
  ERROR_DIAGNOSTICS_PROVIDER: "auto",
  CAPMONSTER_API_BASE_URL: "https://api.capmonster.cloud",
  CAPMONSTER_API_KEY: args.get("capmonster-api-key") ?? "",
  CAPGURU_API_BASE_URL: "https://api.cap.guru",
  CAPGURU_API_KEY: args.get("capguru-api-key") ?? "",
  RUCAPTCHA_API_BASE_URL: "https://api.rucaptcha.com",
  RUCAPTCHA_API_KEY: process.env.RUCAPTCHA_API_KEY ?? "",
  SITE_CHECK_SCHEDULER_ENABLED: "true",
  SITE_CHECK_SCHEDULER_RUN_ON_START: "false",
  SITE_CHECK_SCHEDULER_INTERVAL_MS: "3600000",
  SITE_CHECK_SCHEDULER_MAX_AGE_HOURS: "24",
  SITE_CHECK_SCHEDULER_LIMIT: "20",
  SITE_CHECK_TARGET_URL: "https://example.com/",
  SITE_CHECK_ANCHOR: "VeriFlow scheduled check",
  SITE_CHECK_DESCRIPTION: "Scheduled MVP3 check",
  BACKUP_AGE_RECIPIENT: args.get("backup-age-recipient") ?? "",
  BACKUP_RETENTION_DAYS: "90",
  BACKUP_SECRET_REGISTRY_DIR: "/secrets"
};

env.DATABASE_URL = `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@postgres:5432/${env.POSTGRES_DB}?schema=public`;

const content = Object.entries(env)
  .map(([key, value]) => `${key}=${shellEscape(value)}`)
  .join("\n");

writeFileSync(output, `${content}\n`, { mode: 0o600 });
console.log(`Wrote ${output}`);
console.log(`APP_DOMAIN=${appDomain}`);
console.log("ADMIN_PASSWORD and TOTP seed were written to the env file only.");

function secret(bytes) {
  return randomBytes(bytes).toString("base64url");
}

function readablePassword() {
  return `${secret(9)}-${secret(9)}-${secret(9)}`;
}

function shellEscape(value) {
  if (/^[A-Za-z0-9_./:@?=-]*$/.test(value)) return value;
  return JSON.stringify(value);
}

function base32(buffer) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}
